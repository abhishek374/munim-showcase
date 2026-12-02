"""GraphQL documents for the Shopify Admin API (version pinned in client.API_VERSION).

Field names checked against shopify.dev/docs/api/admin-graphql/2026-07 (Order, LineItem,
Refund, RefundLineItem, Return, ReturnLineItemType, ShippingLine, ProductVariant,
InventoryItem, InventoryLevel, Location, Customer, DeliveryProfile,
DiscountAutomaticFreeShipping, bulk operations) on 1-Oct-2026. REST `note_attributes`
(where GoKwik writes UTMs) is `customAttributes` in GraphQL.

Customer data: only `customer { id }` is ever asked for (no name, email, phone or
address). It is protected customer data (level 1); a store whose app is not approved for
it gets ACCESS_DENIED, and the connector then re-asks without it (see connector.py).

Cost: Shopify multiplies nested connections (`first` x node cost) and rejects a query
over 1,000 points, so connections nested in orders stay small (lineItems 5, shipping
lines 2) and anything longer is fetched by a sized follow-up (`order_details`). Page
sizes come from cost.largest_page, and test_shopify_streams pins every document.

Bulk operations (bulkOperationRunQuery) take the same fields with `edges { node }`
connections, no `first`, at most five connections, only Node types as connections and
no connection inside a list (so refunds' lines and returns' lines are completed by the
same follow-up).
"""
from __future__ import annotations

import re

from ..base import ConnectorError

SHOP = """
query Shop {
  shop { name myshopifyDomain ianaTimezone currencyCode }
  currentAppInstallation { accessScopes { handle } }
}
"""

M = "{ shopMoney { amount currencyCode } }"

_DISCOUNT_APPLICATION = """discountApplication {
        __typename index allocationMethod targetSelection targetType
        value { __typename ... on MoneyV2 { amount } ... on PricingPercentageValue { percentage } }
        ... on DiscountCodeApplication { code }
        ... on AutomaticDiscountApplication { title }
        ... on ManualDiscountApplication { title }
        ... on ScriptDiscountApplication { title }
      }"""

LINE_FIELDS = f"""id sku name title vendor quantity currentQuantity isGiftCard requiresShipping
      variant {{ id }} product {{ id }}
      originalTotalSet {M} discountedTotalSet {M}
      taxLines {{ rate title priceSet {M} }}
      discountAllocations {{ allocatedAmountSet {M} {_DISCOUNT_APPLICATION} }}"""

SHIPPING_LINE_FIELDS = f"""id title code source carrierIdentifier isRemoved
      originalPriceSet {M} discountedPriceSet {M}
      taxLines {{ rate title priceSet {M} }}
      discountAllocations {{ allocatedAmountSet {M} {_DISCOUNT_APPLICATION} }}"""

_REFUND_HEAD = f"id legacyResourceId createdAt processedAt note totalRefundedSet {M}"


def _order_head(customer: bool) -> str:
    return f"""id legacyResourceId name createdAt processedAt updatedAt cancelledAt cancelReason closedAt test
    displayFinancialStatus displayFulfillmentStatus currencyCode presentmentCurrencyCode taxesIncluded
    sourceName paymentGatewayNames tags discountCodes
    subtotalPriceSet {M}
    currentSubtotalPriceSet {M}
    totalDiscountsSet {M}
    currentTotalDiscountsSet {M}
    totalTaxSet {M}
    currentTotalTaxSet {M}
    totalShippingPriceSet {M}
    currentShippingPriceSet {M}
    totalPriceSet {M}
    currentTotalPriceSet {M}
    totalRefundedSet {M}
    totalRefundedShippingSet {M}
    customAttributes {{ key value }}
    {"customer { id }" if customer else ""}"""


LINES_PER_ORDER = 5           # an order with more lines is completed by order_details
SHIPPING_LINES_PER_ORDER = 2
REFUNDS_PER_ORDER = 10        # refund headers; their lines come from order_details
RETURNS_PER_ORDER = 5


def orders(customer: bool = True) -> str:
    """Paged incremental orders (sorted by updatedAt): header, lines (first 5),
    shipping lines, refund headers and return ids."""
    return f"""
query Orders($first: Int!, $after: String, $query: String) {{
  orders(first: $first, after: $after, query: $query, sortKey: UPDATED_AT) {{
    pageInfo {{ hasNextPage endCursor }}
    nodes {{
    {_order_head(customer)}
    lineItems(first: {LINES_PER_ORDER}) {{ pageInfo {{ hasNextPage endCursor }} nodes {{ {LINE_FIELDS} }} }}
    shippingLines(first: {SHIPPING_LINES_PER_ORDER}) {{ nodes {{ {SHIPPING_LINE_FIELDS} }} }}
    refunds(first: {REFUNDS_PER_ORDER}) {{ {_REFUND_HEAD} }}
    returns(first: {RETURNS_PER_ORDER}) {{ nodes {{ id }} }}
    }}
  }}
}}
"""


_GID = re.compile(r"^gid://shopify/[A-Za-z]+/\d+$")
_CURSOR = re.compile(r"^[A-Za-z0-9+/=_-]{1,512}$")


def _search_literal(search: str) -> str:
    if '"' in search or "\\" in search:
        raise ConnectorError("invalid search filter")
    return search


def bulk_orders(search: str | None, customer: bool = True) -> str:
    """The full-history export. `shippingLine` (the order's shipping summary) stands in
    for the `shippingLines` connection, which is not a Node type and so cannot be bulked."""
    q = f'(query: "{_search_literal(search)}")' if search else ""
    return f"""
{{
  orders{q} {{
    edges {{ node {{
    {_order_head(customer)}
    shippingLine {{ {SHIPPING_LINE_FIELDS} }}
    refunds {{ {_REFUND_HEAD} }}
    lineItems {{ edges {{ node {{ {LINE_FIELDS} }} }} }}
    returns {{ edges {{ node {{ id }} }} }}
    }} }}
  }}
}}
"""


def order_detail_alias(alias: str, order_id: str, *, refunds: int, returns: int, lines: int,
                       line_cursor: str | None = None) -> str:
    """One aliased `order(id:)` block, sized to what the order actually has: its refunds
    and returns with all their lines, and the rest of its line items when the main query
    truncated them."""
    if not _GID.match(order_id) or (line_cursor and not _CURSOR.match(line_cursor)):
        raise ConnectorError("invalid order id")
    lines = max(1, min(lines, 250))
    parts = ["id"]
    if refunds:
        parts.append(f"""refunds(first: {refunds}) {{ {_REFUND_HEAD}
      refundLineItems(first: {lines}) {{ nodes {{ id quantity restockType lineItem {{ id }} priceSet {M} subtotalSet {M} totalTaxSet {M} }} }} }}""")
    if returns:
        parts.append(f"""returns(first: {returns}) {{ nodes {{ id name status createdAt closedAt totalQuantity
      returnLineItems(first: {lines}) {{ nodes {{ __typename id quantity returnReasonNote
        returnReasonDefinition {{ handle name }}
        ... on ReturnLineItem {{ fulfillmentLineItem {{ lineItem {{ id }} }} }} }} }} }} }}""")
    if line_cursor:
        parts.append(f"""lineItems(first: 50, after: "{line_cursor}") {{ pageInfo {{ hasNextPage endCursor }} nodes {{ {LINE_FIELDS} }} }}""")
    body = "\n    ".join(parts)
    return f'{alias}: order(id: "{order_id}") {{\n    {body}\n  }}'


def order_details(blocks: list[str]) -> str:
    return "query OrderDetails {\n  " + "\n  ".join(blocks) + "\n}\n"


# -- products, variants, inventory items (full refresh, bulk) ---------------------
# Images (URLs only, for a picture next to a product's name): the product's featured media
# via its preview image (`featuredImage` is deprecated; `preview` also covers a video or 3D
# model as the featured media), and the variant's own `image`. `ProductVariant.image` is
# deprecated in favour of the `media` connection, but a connection there would be a third
# nesting level, which bulk operations reject; the deprecated field is still served in
# 2026-07. Both are plain objects, not connections, so they add no cost multiplier.
BULK_PRODUCTS = """
{
  products {
    edges { node {
      id legacyResourceId title handle productType vendor tags status createdAt updatedAt publishedAt
      featuredMedia { preview { image { url } } }
      variants { edges { node {
        id legacyResourceId sku title price compareAtPrice inventoryPolicy barcode taxable position
        createdAt updatedAt
        image { url }
        selectedOptions { name value }
        inventoryItem { id legacyResourceId tracked requiresShipping unitCost { amount currencyCode } }
      } } }
    } }
  }
}
"""

# -- inventory levels (daily snapshot, bulk) ---------------------------------------
BULK_INVENTORY = """
{
  inventoryItems {
    edges { node {
      id legacyResourceId sku tracked updatedAt
      inventoryLevels { edges { node {
        id updatedAt location { id }
        quantities(names: ["available", "on_hand", "committed", "incoming"]) { name quantity }
      } } }
    } }
  }
}
"""

# -- locations (full refresh, paged) -----------------------------------------------
LOCATIONS = """
query Locations($first: Int!, $after: String) {
  locations(first: $first, after: $after, includeInactive: true) {
    pageInfo { hasNextPage endCursor }
    nodes {
      id legacyResourceId name isActive fulfillsOnlineOrders hasActiveInventory
      createdAt updatedAt deactivatedAt
      address { city province provinceCode countryCode zip }
    }
  }
}
"""

# -- shipping config (daily snapshot, paged) ---------------------------------------
DELIVERY_PROFILES = """
query DeliveryProfiles($first: Int!, $after: String) {
  deliveryProfiles(first: $first, after: $after) {
    pageInfo { hasNextPage endCursor }
    nodes { id name default }
  }
}
"""

ZONES_PER_GROUP = 10
METHODS_PER_ZONE = 10
DELIVERY_PROFILE = f"""
query DeliveryProfile($id: ID!) {{
  deliveryProfile(id: $id) {{
    id name default
    profileLocationGroups {{
      locationGroup {{ id }}
      locationGroupZones(first: {ZONES_PER_GROUP}) {{
        pageInfo {{ hasNextPage endCursor }}
        nodes {{
          zone {{ id name }}
          methodDefinitions(first: {METHODS_PER_ZONE}) {{
            pageInfo {{ hasNextPage endCursor }}
            nodes {{
              id name active
              rateProvider {{ __typename ... on DeliveryRateDefinition {{ id price {{ amount currencyCode }} }} }}
              methodConditions {{ field operator conditionCriteria {{ __typename ... on MoneyV2 {{ amount currencyCode }} ... on Weight {{ unit value }} }} }}
            }}
          }}
        }}
      }}
    }}
  }}
}}
"""

_MIN_REQ = """minimumRequirement { __typename
          ... on DiscountMinimumSubtotal { greaterThanOrEqualToSubtotal { amount currencyCode } }
          ... on DiscountMinimumQuantity { greaterThanOrEqualToQuantity } }
        maximumShippingPrice { amount currencyCode }"""

FREE_SHIPPING_DISCOUNTS = f"""
query FreeShippingDiscounts($first: Int!, $after: String) {{
  discountNodes(first: $first, after: $after, query: "type:free_shipping") {{
    pageInfo {{ hasNextPage endCursor }}
    nodes {{
      id
      discount {{
        __typename
        ... on DiscountAutomaticFreeShipping {{ title status startsAt endsAt {_MIN_REQ} }}
        ... on DiscountCodeFreeShipping {{ title status startsAt endsAt {_MIN_REQ} }}
      }}
    }}
  }}
}}
"""

# -- discounts (incremental by updatedAt, paged; scope read_discounts) --------------------
# Every discount, code and automatic, with when it was made, its kind, status and use. Field
# names checked against shopify.dev/docs/api/admin-graphql/2026-07 (discountNodes, DiscountSortKeys,
# DiscountCodeBasic) on 4-Oct-2026: `discountNodes(query:)` filters on updated_at and sorts by
# UPDATED_AT. The app-made kinds have no `summary`. `discountClass` is deprecated, so `discountClasses` (a list). The first few codes
# of a code discount ride along (to join to orders' discount codes); `codesCount` says how many
# it has (a bulk-generated discount can have thousands).
CODES_PER_DISCOUNT = 5
_DISCOUNT_COMMON = "title status createdAt updatedAt startsAt endsAt asyncUsageCount discountClasses"
_CODE_EXTRA = f"""usageLimit appliesOncePerCustomer codesCount {{ count precision }}
          codes(first: {CODES_PER_DISCOUNT}) {{ nodes {{ code asyncUsageCount }} }}"""
_GETS_VALUE = """customerGets { value { __typename
            ... on DiscountPercentage { percentage }
            ... on DiscountAmount { amount { amount currencyCode } appliesOnEachItem } } }"""
DISCOUNTS = f"""
query Discounts($first: Int!, $after: String, $query: String) {{
  discountNodes(first: $first, after: $after, query: $query, sortKey: UPDATED_AT) {{
    pageInfo {{ hasNextPage endCursor }}
    nodes {{
      id
      discount {{
        __typename
        ... on DiscountCodeBasic {{ summary {_DISCOUNT_COMMON} {_CODE_EXTRA} {_GETS_VALUE} }}
        ... on DiscountCodeBxgy {{ summary {_DISCOUNT_COMMON} {_CODE_EXTRA} }}
        ... on DiscountCodeFreeShipping {{ summary {_DISCOUNT_COMMON} {_CODE_EXTRA} }}
        ... on DiscountCodeApp {{ {_DISCOUNT_COMMON} {_CODE_EXTRA} }}
        ... on DiscountAutomaticBasic {{ summary {_DISCOUNT_COMMON} {_GETS_VALUE} }}
        ... on DiscountAutomaticBxgy {{ summary {_DISCOUNT_COMMON} }}
        ... on DiscountAutomaticFreeShipping {{ summary {_DISCOUNT_COMMON} }}
        ... on DiscountAutomaticApp {{ {_DISCOUNT_COMMON} }}
      }}
    }}
  }}
}}
"""

# -- shop policies (daily snapshot; scope read_legal_policies) -----------------------------
# The free-text policies (2026-07: Shop.shopPolicies, ShopPolicy { id type title body url
# createdAt updatedAt }). The structured return rules are a separate document because only
# Admin API 2026-10 serves them (`returnPolicyProfiles`, ReturnPolicyProfile, ReturnPoliciesReturnRules;
# `returnRules` null = rules off, `returnWindowDays` -1 = unlimited), sent with that version.
SHOP_POLICIES = """
query ShopPolicies {
  shop { shopPolicies { id type title body url createdAt updatedAt } }
}
"""
RETURN_RULES_VERSION = "2026-10"
RETURN_POLICY_PROFILES = """
query ReturnPolicyProfiles($first: Int!, $after: String) {
  returnPolicyProfiles(first: $first, after: $after) {
    pageInfo { hasNextPage endCursor }
    nodes {
      id name default updatedAt
      returnRules { canAcceptReturns returnWindowDays returnWindowStartingFrom }
    }
  }
}
"""

# -- customers (ids and counts only) -------------------------------------------------
_CUSTOMER_FIELDS = "id legacyResourceId createdAt updatedAt numberOfOrders"
CUSTOMERS = f"""
query Customers($first: Int!, $after: String, $query: String) {{
  customers(first: $first, after: $after, query: $query, sortKey: UPDATED_AT) {{
    pageInfo {{ hasNextPage endCursor }}
    nodes {{ {_CUSTOMER_FIELDS} }}
  }}
}}
"""


def bulk_customers(search: str | None) -> str:
    q = f'(query: "{_search_literal(search)}")' if search else ""
    return f"{{ customers{q} {{ edges {{ node {{ {_CUSTOMER_FIELDS} }} }} }} }}"


# -- bulk operation plumbing ----------------------------------------------------------
BULK_RUN = """
mutation BulkRun($query: String!) {
  bulkOperationRunQuery(query: $query) {
    bulkOperation { id status }
    userErrors { field message code }
  }
}
"""

BULK_STATUS = """
query BulkStatus($id: ID!) {
  bulkOperation(id: $id) { id status errorCode objectCount url partialDataUrl }
}
"""
