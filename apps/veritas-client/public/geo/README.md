# Bundled Geographic Data

- `ne_110m_admin_0_countries.geojson`: Natural Earth 1:110m Cultural Vectors — Admin 0 Countries (177 features).
- **Source:** https://github.com/nvkelso/natural-earth-vector/blob/master/geojson/ne_110m_admin_0_countries.geojson
- **License:** Public Domain (Natural Earth terms of use).
- **Why bundled locally:** Eliminates runtime external fetches to `raw.githubusercontent.com` in `event-globe.tsx`, `hex-tactical-map.tsx`, and `narrative-globe.tsx` so maps render reliably offline or behind restricted networks.
