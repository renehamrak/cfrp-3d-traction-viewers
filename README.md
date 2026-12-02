# Interactive 3D Interfacial Traction & Damage Viewers

Companion WebGL visualization site for Section 6.3 of the MSc Thesis:
**"Micro Mechanical Properties and Failure Modes of Carbon Fiber Pultrusions: Influence of Fiber Geometry"** (Rene Hamrak, Aarhus University & Vestas Wind Systems A/S).

## Live Viewers (GitHub Pages)
- **Overview**: https://renehamrak.github.io/cfrp-3d-traction-viewers/
- **Circular Fiber Suite (32 models)**: https://renehamrak.github.io/cfrp-3d-traction-viewers/circular.html
- **Non-Circular Fiber Suite (64 models)**: https://renehamrak.github.io/cfrp-3d-traction-viewers/non-circular.html

## Contents
- `index.html` — Overview landing page linking both 3D suites
- `circular.html` — 32 Circular fiber unit cells (`data/circular/*.bin.gz`, 26.8 MB)
- `non-circular.html` — 64 Trilobal & Rounded Triangular unit cells (`data/non-circular/*.bin.gz`, 94.6 MB)
- `viewer_core.js`, `viewer_style.css` — Native browser gzip binary stream loader + Plotly 3D WebGL renderer
- Total size: **121.4 MB** (max single file `7.18 MB`; exact `0.1 MPa` precision across all Riks loading increments)
