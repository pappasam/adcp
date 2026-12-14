---
"adcontextprotocol": minor
---

Creative: an image or video asset can carry `aspect_alternates`, other files of the same creative at different aspect ratios, and a slot can declare the `aspect_ratios` it accepts and the `required_aspect_ratios` coverage it needs. The seller serves one file per impression. A carousel card carries alternates on its `media`, which keeps square and vertical files for each card paired. Consumers that ignore the field see the primary asset. Reference vectors are in `static/test-vectors/canonical-aspect-alternates.json` (#8932).
