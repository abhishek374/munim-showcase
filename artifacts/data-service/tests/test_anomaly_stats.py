"""Pure tests for anomaly_stats.py — the distributions against known values,
BH, robust z, EB shrinkage and the denominator rule. No pandas, no data.

Run from artifacts/data-service:
    python -m unittest tests.test_anomaly_stats
"""

import math
import os
import sys
import unittest

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

import anomaly_stats as S  # noqa: E402


class NormalTests(unittest.TestCase):
    def test_sf_known_points(self):
        self.assertAlmostEqual(S.norm_sf(0.0), 0.5, places=12)
        self.assertAlmostEqual(S.norm_sf(1.959964), 0.025, places=6)
        self.assertAlmostEqual(S.two_sided_normal_p(1.959964), 0.05, places=5)
        self.assertEqual(S.two_sided_normal_p(float("nan")), 1.0)


class RobustZTests(unittest.TestCase):
    def test_median_mad_scaling(self):
        hist = [-10, -5, 0, 5, 10, -2, 2, 0]
        z, scale = S.robust_z(30.0, hist)
        # median 0, MAD = median(|x|) = median(0,0,2,2,5,5,10,10) = 3.5 → σ 5.19
        self.assertAlmostEqual(scale, 1.4826 * 3.5, places=6)
        self.assertAlmostEqual(z, 30.0 / (1.4826 * 3.5), places=6)

    def test_too_little_history(self):
        self.assertEqual(S.robust_z(5.0, [1, 2]), (None, 0.0))

    def test_zero_mad_falls_back_to_mean_abs_dev(self):
        hist = [0, 0, 0, 0, 0, 0, 0, 7]  # MAD 0, mean |dev| 0.875
        z, scale = S.robust_z(7.0, hist)
        self.assertAlmostEqual(scale, 0.875 * 1.2533, places=6)
        self.assertGreater(z, 5)

    def test_perfectly_flat_history(self):
        z, _ = S.robust_z(0.0, [0, 0, 0, 0])
        self.assertEqual(z, 0.0)
        z, _ = S.robust_z(3.0, [0, 0, 0, 0])
        self.assertTrue(math.isinf(z))


class PoissonTests(unittest.TestCase):
    def test_cdf_matches_closed_form(self):
        # P(X ≤ 2 | λ=3) = e^-3 (1 + 3 + 4.5) = 0.42319
        self.assertAlmostEqual(S.poisson_cdf(2, 3.0), 0.4231901, places=6)

    def test_two_sided_symmetric_center(self):
        self.assertEqual(S.poisson_two_sided(3, 3.0), 1.0)
        self.assertLess(S.poisson_two_sided(20, 3.0), 1e-8)
        self.assertLess(S.poisson_two_sided(0, 12.0), 1e-4)

    def test_normal_approximation_regime_is_continuous(self):
        # Just above the exact limit the approximation must agree with the
        # exact sum to a few decimals.
        lam = S._EXACT_LIMIT + 1
        approx = S.poisson_cdf(lam + 60, lam)
        self.assertGreater(approx, 0.8)
        self.assertLess(approx, 0.9)


class NegativeBinomialTests(unittest.TestCase):
    def test_reduces_toward_poisson_with_huge_size(self):
        p_nb = S.nb_two_sided(8, 3.0, 1e9)
        p_po = S.poisson_two_sided(8, 3.0)
        self.assertAlmostEqual(p_nb, p_po, places=4)

    def test_overdispersion_widens_the_tail(self):
        self.assertGreater(S.nb_two_sided(160, 100.0, 5.0), S.poisson_two_sided(160, 100.0))

    def test_size_from_dispersion(self):
        self.assertEqual(S.nb_size_from_dispersion(100, 1.0), float("inf"))
        self.assertAlmostEqual(S.nb_size_from_dispersion(100, 3.0), 50.0)

    def test_count_test_picks_by_dispersion(self):
        self.assertEqual(S.count_test(130, 100, 1.2)[0], "poisson")
        self.assertEqual(S.count_test(130, 100, 4.0)[0], "neg-binomial")


class DispersionTests(unittest.TestCase):
    def test_poisson_like_history_is_near_one(self):
        obs = [98, 105, 92, 110, 101, 97, 103, 95]
        exp = [100] * 8
        phi = S.dispersion(obs, exp)
        self.assertGreater(phi, 0.2)
        self.assertLess(phi, 1.0)

    def test_needs_three_points(self):
        self.assertIsNone(S.dispersion([1, 2], [1, 2]))


class BinomialTests(unittest.TestCase):
    def test_cdf_known_value(self):
        # P(X ≤ 3 | n=10, p=0.5) = 176/1024
        self.assertAlmostEqual(S.binom_cdf(3, 10, 0.5), 176 / 1024, places=9)

    def test_two_sided(self):
        self.assertEqual(S.binom_two_sided(5, 10, 0.5), 1.0)
        self.assertLess(S.binom_two_sided(0, 30, 0.5), 1e-6)
        self.assertAlmostEqual(S.binom_two_sided(9, 10, 0.5), 2 * (1 - S.binom_cdf(8, 10, 0.5)), places=9)

    def test_large_n_uses_normal(self):
        p = S.binom_two_sided(2600, 5000, 0.5)
        self.assertLess(p, 0.01)


class VolumeRuleTests(unittest.TestCase):
    def test_denominator_floor(self):
        self.assertFalse(S.sufficient_volume(29, 0.5))
        self.assertTrue(S.sufficient_volume(30, 0.5))

    def test_expected_successes_floor(self):
        # 40 sessions at a 2 % rate → 0.8 expected purchases: not judgeable.
        self.assertFalse(S.sufficient_volume(40, 0.02))
        self.assertTrue(S.sufficient_volume(400, 0.02))


class ShrinkageTests(unittest.TestCase):
    def test_small_slice_moves_toward_pool(self):
        ks = [50, 48, 52, 49, 2]
        ns = [1000, 1000, 1000, 1000, 20]
        shrunk, strength = S.eb_shrink_rate(2, 20, ks, ns, 0.05)
        raw = 2 / 20
        self.assertLess(shrunk, raw)
        self.assertGreater(shrunk, 0.05)
        self.assertGreater(strength, 1)

    def test_large_slice_barely_moves(self):
        ks = [50, 48, 52, 49, 500]
        ns = [1000, 1000, 1000, 1000, 10000]
        shrunk, _ = S.eb_shrink_rate(500, 10000, ks, ns, 0.05)
        self.assertAlmostEqual(shrunk, 0.05, places=3)


class BHTests(unittest.TestCase):
    def test_known_adjustment(self):
        p = [0.01, 0.04, 0.03, 0.20, None]
        q = S.bh_adjust(p)
        # sorted: 0.01(1), 0.03(2), 0.04(3), 0.20(4); m=4
        self.assertAlmostEqual(q[0], 0.04, places=9)
        self.assertAlmostEqual(q[2], min(0.03 * 4 / 2, 0.04 * 4 / 3), places=9)
        self.assertAlmostEqual(q[1], 0.04 * 4 / 3, places=9)
        self.assertAlmostEqual(q[3], 0.20, places=9)
        self.assertIsNone(q[4])

    def test_monotone(self):
        q = S.bh_adjust([0.001, 0.002, 0.5, 0.6, 0.7])
        self.assertTrue(all(a <= b for a, b in zip(sorted(q), sorted(q)[1:])))


class SeasonalExpectationTests(unittest.TestCase):
    def _weekly(self, weeks=10, base=100.0, sat=200.0):
        from datetime import date as Date, timedelta

        start = Date(2026, 1, 4)  # a Sunday
        s = {}
        for i in range(weeks * 7):
            d = start + timedelta(days=i)
            s[d.isoformat()] = sat if d.weekday() == 5 else base
        return s, start

    def test_same_weekday_median(self):
        s, start = self._weekly()
        from datetime import timedelta

        last_sat = (start + timedelta(days=9 * 7 + 6)).isoformat()
        exp = S.seasonal_median_expectation(s, [last_sat], 28, 7)
        self.assertEqual(exp, 200.0)
        last_mon = (start + timedelta(days=9 * 7 + 1)).isoformat()
        self.assertEqual(S.seasonal_median_expectation(s, [last_mon], 28, 7), 100.0)

    def test_exclusions_drop_dates_from_the_pool(self):
        s, start = self._weekly()
        from datetime import timedelta

        # Poison two of the four prior Saturdays; the median with them in is
        # pulled up, with them excluded it is the honest 200.
        spike1 = (start + timedelta(days=8 * 7 + 6)).isoformat()
        spike2 = (start + timedelta(days=7 * 7 + 6)).isoformat()
        s[spike1] = 900.0
        s[spike2] = 950.0
        last_sat = (start + timedelta(days=9 * 7 + 6)).isoformat()
        raw = S.seasonal_median_expectation(s, [last_sat], 28, 7)
        excl = S.seasonal_median_expectation(s, [last_sat], 28, 7, {spike1, spike2})
        self.assertGreater(raw, 200.0)
        self.assertEqual(excl, 200.0)

    def test_weekday_strength(self):
        s, _ = self._weekly()
        self.assertGreater(S.weekday_strength(s), 0.9)
        flat = {d: 100.0 for d in s}
        self.assertEqual(S.weekday_strength(flat), 0.0)

    def test_trailing_and_last_year(self):
        s, start = self._weekly(weeks=60)
        from datetime import timedelta

        day = (start + timedelta(days=59 * 7 + 1)).isoformat()
        self.assertAlmostEqual(S.trailing_mean_expectation(s, [day], 28), (24 * 100 + 4 * 200) / 28, places=6)
        self.assertEqual(S.last_year_expectation(s, [day]), 100.0)


class DecisionBandTests(unittest.TestCase):
    def test_z_crit(self):
        self.assertAlmostEqual(S.z_crit(0.05), 1.959964, places=5)
        self.assertAlmostEqual(S.z_crit(0.01), 2.575829, places=5)
        self.assertAlmostEqual(S.norm_sf(S.norm_isf(0.2)), 0.2, places=8)

    def test_robust_z_uncentered_gives_the_band_by_construction(self):
        hist = [10.0, -12.0, 8.0, -9.0, 30.0, -25.0, 5.0, -7.0]  # percent residuals
        z, sigma = S.robust_z(20.0, hist, center=False)
        self.assertAlmostEqual(z, 20.0 / sigma)
        band = S.z_crit(0.05) * sigma
        for dev in (band * 0.99, band * 1.01, -band * 0.99, -band * 1.01):
            zz, _ = S.robust_z(dev, hist, center=False)
            self.assertEqual(S.two_sided_normal_p(zz) < 0.05, abs(dev) > band)

    def test_count_decision_band_is_the_flip_point(self):
        for mu, phi in ((40.0, None), (40.0, 2.5), (2000.0, None), (2000.0, 4.0), (7.0, None)):
            up, down = S.count_decision_band(mu, phi, 0.05)
            self.assertIsNotNone(up)
            for k in range(0, int(mu * 3) + 5):
                dev = (k - mu) / mu * 100.0
                p = S.count_test(k, mu, phi)[1]
                band = up if dev >= 0 else down
                if band is None:
                    self.assertGreaterEqual(p, 0.05, f"mu={mu} phi={phi} k={k}: no band on this side but the test flags")
                    continue
                self.assertEqual(p < 0.05, abs(dev) > band, f"mu={mu} phi={phi} k={k} dev={dev:.1f} band={band:.1f} p={p:.4f}")

    def test_binom_decision_band_is_the_flip_point(self):
        for n, p0 in ((400, 0.92), (60, 0.5), (35, 0.9), (5000, 0.03)):
            up, down = S.binom_decision_band(n, p0, 0.05)
            for k in range(0, n + 1):
                dev = (k / n - p0) / p0 * 100.0
                p = S.binom_two_sided(k, n, p0)
                band = up if dev >= 0 else down
                if band is None:
                    self.assertGreaterEqual(p, 0.05, f"n={n} p0={p0} k={k}: no band on this side but the test flags")
                    continue
                self.assertEqual(p < 0.05, abs(dev) > band, f"n={n} p0={p0} k={k} dev={dev:.1f} band={band:.1f} p={p:.4f}")


if __name__ == "__main__":
    unittest.main()
