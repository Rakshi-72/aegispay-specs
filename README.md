# aegispay-specs — Interactive Architecture & Technical Specs Portal

Zero-build static **HTML / CSS / JS + SVG** documentation portal for the entire AegisPay platform.

## Open Locally
- Double-click [index.html](file:///D:/coding/aegispay-specs/index.html) directly in any browser (works 100% offline — zero external CDNs or bundlers!), **or**
- Serve via any static server, e.g. `python -m http.server 8090` inside `D:\coding\aegispay-specs\`.

## Pages
- `index.html` — Interactive clickable **SVG architecture diagram** with **layer filters** (`HTTP`/`gRPC`/`Kafka`/`Data`/`OTLP`) and drafting title block (click any component to open `component.html?id=<id>` in a **new window**) + payment sequence overview + numbered Component Index.
- `uml.html` — **10 SVG UML diagrams** (`OP-01`–`OP-10`): sequence diagrams for every REST/gRPC/Kafka operation (`alt`/`par`, BOLA `404`, Inbox `E11000`, SSRF/HMAC, retry/replay), `PaymentState` state machine, and core domain class diagram.
- `component.html?id=<id>` — Dedicated deep-dive component spec with SVG connection mini-diagram, ports, APIs, Kafka, MongoDB, security, and key properties.
- `apis.html` — Searchable/filterable REST (OpenAPI v1/v2) + gRPC (Protobuf v3) catalog.
- `kafka.html` — Kafka KRaft topic catalog, Avro v1/v2 schemas, and SVG retry ladder + pure-EDA replay diagram.
- `mongodb.html` — All 4 isolated databases, collections, indexes, TTLs, and `$jsonSchema` validators.
- `platform.html` — All 7 repositories, 13 SDK/contract modules, GitOps (`iso → qcp → uat → pdt → prd`), and ADRs `001–012`.

## Mandatory Maintenance Rule
Whenever **any** change is made to AegisPay (new/modified endpoint, gRPC RPC, Kafka topic, Avro schema, MongoDB collection/index/TTL, SDK module, security posture, port, or deploy config), **update [data/catalog.js](file:///D:/coding/aegispay-specs/data/catalog.js)** (and the inline SVG in `index.html` / `kafka.html` if topology changes) in the same change set.
