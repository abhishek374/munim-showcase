# Retrieval eval — legacy

135 queries: 45 known questions + 90 paraphrases written for this eval. Graph: 1309 nodes, 1309 with gemini-embedding-001 vectors (768d). Function tags and rewrite from gemini-3.5-flash-lite (the router's new section, alone).

Gold items in this mode: metrics on 129, tables on 135, gotchas on 102 queries.

| Config | metrics R@5 | R@10 | MRR | tables R@5 | R@10 | MRR | gotchas R@5 | R@10 | MRR | **mean R@5** | **R@10** | **MRR** |
|---|---|---|---|---|---|---|---|---|---|---|---|---|
| (a0) today: v1 BM25 code, v1 nodes | 0.554 | 0.674 | 0.462 | 0.715 | 0.812 | 0.609 | — | — | — | **0.635** | **0.743** | **0.535** |
| (a) BM25 | 0.550 | 0.686 | 0.473 | 0.712 | 0.837 | 0.629 | 0.686 | 0.833 | 0.491 | **0.650** | **0.785** | **0.531** |
| (a) BM25 + function tags | 0.589 | 0.694 | 0.482 | 0.749 | 0.857 | 0.663 | 0.686 | 0.843 | 0.497 | **0.675** | **0.798** | **0.547** |
| (b) embeddings | 0.729 | 0.826 | 0.610 | 0.736 | 0.823 | 0.686 | 0.765 | 0.873 | 0.511 | **0.743** | **0.841** | **0.602** |
| (b) embeddings + function tags | 0.752 | 0.849 | 0.620 | 0.756 | 0.851 | 0.695 | 0.765 | 0.873 | 0.511 | **0.757** | **0.857** | **0.609** |
| (c) hybrid (RRF) | 0.698 | 0.857 | 0.603 | 0.763 | 0.852 | 0.688 | 0.843 | 0.912 | 0.529 | **0.768** | **0.873** | **0.607** |
| (c) hybrid + function tags | 0.721 | 0.860 | 0.606 | 0.774 | 0.872 | 0.695 | 0.853 | 0.912 | 0.533 | **0.783** | **0.881** | **0.612** |
| BM25 + rewrite | 0.637 | 0.722 | 0.481 | 0.747 | 0.893 | 0.644 | 0.686 | 0.804 | 0.481 | **0.690** | **0.806** | **0.536** |
| BM25 + function tags + rewrite | 0.652 | 0.783 | 0.489 | 0.786 | 0.899 | 0.664 | 0.686 | 0.814 | 0.489 | **0.708** | **0.832** | **0.547** |
| embeddings + rewrite | 0.717 | 0.867 | 0.626 | 0.733 | 0.849 | 0.704 | 0.775 | 0.873 | 0.540 | **0.742** | **0.863** | **0.623** |
| embeddings + function tags + rewrite | 0.733 | 0.877 | 0.631 | 0.758 | 0.880 | 0.712 | 0.775 | 0.873 | 0.545 | **0.755** | **0.877** | **0.629** |
| hybrid + rewrite | 0.707 | 0.850 | 0.613 | 0.769 | 0.883 | 0.725 | 0.814 | 0.902 | 0.540 | **0.763** | **0.878** | **0.626** |
| hybrid + function tags + rewrite | 0.722 | 0.850 | 0.618 | 0.777 | 0.895 | 0.733 | 0.814 | 0.902 | 0.549 | **0.771** | **0.882** | **0.633** |
| hybrid + GOLD function tags (oracle) | 0.721 | 0.868 | 0.606 | 0.770 | 0.860 | 0.687 | 0.853 | 0.912 | 0.533 | **0.781** | **0.880** | **0.609** |
| hybrid + function tags, narrow | 0.721 | 0.860 | 0.610 | 0.774 | 0.879 | 0.697 | 0.853 | 0.922 | 0.541 | **0.783** | **0.887** | **0.616** |
| hybrid + function tags, narrow + rewrite | 0.722 | 0.860 | 0.619 | 0.777 | 0.894 | 0.734 | 0.814 | 0.902 | 0.555 | **0.771** | **0.885** | **0.636** |

Originals vs paraphrases (mean over the three kinds; today's mean is over metrics and tables only):

| Config | originals R@5 | R@10 | MRR | paraphrases R@5 | R@10 | MRR |
|---|---|---|---|---|---|---|
| (a0) today: v1 BM25 code, v1 nodes | 0.666 | 0.777 | 0.546 | 0.619 | 0.727 | 0.530 |
| (a) BM25 | 0.679 | 0.807 | 0.541 | 0.635 | 0.775 | 0.526 |
| (a) BM25 + function tags | 0.709 | 0.808 | 0.553 | 0.658 | 0.793 | 0.544 |
| (b) embeddings | 0.768 | 0.837 | 0.634 | 0.730 | 0.842 | 0.587 |
| (b) embeddings + function tags | 0.776 | 0.855 | 0.637 | 0.748 | 0.859 | 0.594 |
| (c) hybrid (RRF) | 0.749 | 0.870 | 0.627 | 0.777 | 0.875 | 0.596 |
| (c) hybrid + function tags | 0.764 | 0.878 | 0.632 | 0.792 | 0.883 | 0.601 |
| BM25 + rewrite | 0.687 | 0.804 | 0.518 | 0.691 | 0.807 | 0.545 |
| BM25 + function tags + rewrite | 0.702 | 0.834 | 0.534 | 0.711 | 0.831 | 0.554 |
| embeddings + rewrite | 0.750 | 0.853 | 0.629 | 0.738 | 0.868 | 0.620 |
| embeddings + function tags + rewrite | 0.769 | 0.864 | 0.636 | 0.748 | 0.883 | 0.626 |
| hybrid + rewrite | 0.760 | 0.864 | 0.624 | 0.765 | 0.885 | 0.627 |
| hybrid + function tags + rewrite | 0.772 | 0.862 | 0.631 | 0.770 | 0.893 | 0.635 |
| hybrid + GOLD function tags (oracle) | 0.764 | 0.878 | 0.630 | 0.790 | 0.881 | 0.598 |
| hybrid + function tags, narrow | 0.764 | 0.879 | 0.638 | 0.792 | 0.891 | 0.605 |
| hybrid + function tags, narrow + rewrite | 0.772 | 0.865 | 0.637 | 0.770 | 0.895 | 0.635 |

Router function tags vs gold: first function in gold on 134/135; any overlap on 135/135.

Spend this run: embeddings ≈ $0.0000 (0 texts), router ≈ $0.0000 (0 calls, 0 in / 0 out tokens). Cached calls cost nothing.
