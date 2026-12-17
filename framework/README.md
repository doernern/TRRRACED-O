# Experiment Annotation Prototype — DEMO MODE + GraphDB

This prototype implements a live RDF persistence adapter for the
[TRRRACED-O ontology](../TRRRACED-O.ttl) in the repository root. It operates in
two storage modes:

- **DEMO MODE** automatically when GraphDB is offline, no repository named
  `trrraced` exists, or `APP_MODE=demo`. Demo data remains in browser memory.
- **GRAPHDB MODE** when the configured repository is available. The UI loads
  and saves experiments, reusable stimuli, self-report instruments, devices,
  participants, intervals, annotations and explicit session checkpoints as
  ontology-based RDF. Immediate chronological links (`nextInTimeline` /
  `previousInTimeline`) are stored across intervention and annotation types.

See the [RDF and GraphDB contract](docs/knowledge-graph-contract.md) for details
on storage and the API.

## Run

Run the following commands from the `framework` directory.

```bash
# Web UI at http://localhost:8080
docker compose up --build web

# GraphDB: http://localhost:7200
docker compose up -d graphdb
```

After GraphDB starts, use its Workbench to create a repository with ID
`trrraced` and manually import [`TRRRACED-O.ttl`](../TRRRACED-O.ttl) from the
repository root. Then start or reload the web UI:

```bash
docker compose up --build -d
curl http://localhost:8080/api/health
```

A new GraphDB repository starts with empty catalogs. Set `APP_MODE=demo` to
run with in-memory example data. Use `docker compose down` to stop the services
and retain the GraphDB volume.

## Study PDFs

In **Experiment Setup**, select **Ethical review available** to record a review.
In GraphDB mode, you can optionally attach a PDF of up to 10 MiB. Open the
experiment setup again to download, replace, or detach the PDF.

Attach briefing and debriefing PDFs for the study in **Participant information**
below the ethical review. Both attachments are independent. In **Live
Annotations**, the **Baseline** and **Debriefing** cards link to the study PDFs
and let you record each confirmation for the current participant session.

PDF files are stored under `/workspace/data/ethical-reviews` in the Compose
volume `ethical-review-files`. Back up this volume alongside GraphDB. An RDF
export contains the file reference. Detaching a PDF removes the reference
from the experiment and leaves the file in the volume.

## Architecture

- Flask `app/server.py`: `GET /api/health`, `GET /api/state`, `PUT /api/state`
- `app/graphdb_store.py`: RDF4J HTTP/SPARQL client, two app-owned named graphs,
  revision check, safe fallback
- `app/rdf_mapper.py`: bidirectional ontology mapping using RDFLib
- `app/static/js/model.js`: in-memory repository + seeded Corsano device
- `app/static/js/workflow.js`: event/timestamp and intervention state logic
- `app/static/js/app.js`: interface, async initial load and ordered persistence
- GraphDB and the RDF tests use the [ontology in the repository root](../TRRRACED-O.ttl).

## Tests

```bash
node --test tests/*.test.js
python -m pip install -r requirements.txt
python -m unittest discover -s tests -p 'test_*.py'
```

The Python tests simulate the GraphDB SPARQL API in memory; running the tests
does not need Docker or live GraphDB. Actual GraphDB connectivity still needs
local end-to-end verification after repository creation.

## Important limitations

This is a local research prototype and is **not secured for real participant
health data**. Authentication, HTTPS, access control, SHACL validation,
atomic multi-user writes, and an audit trail must be implemented before
production use. Current screens do **not** acquire raw sensor signals or
self-report answers. DEMO MODE changes are never silently imported into a
GraphDB repository. All timestamps are ISO 8601, and stimulus planned
durations are ISO 8601 `xsd:duration` strings, e.g. `PT6M`.

## Temporal ordering

The mapper writes timeline links in both application graphs on each save.
You can follow the full sequence with the SPARQL property path
`trr:nextInTimeline+`.

For existing records that lack timeline links, preview the backfill with
`python scripts/migrate_timeline_fast.py`. After backing up the repository,
run `python scripts/migrate_timeline_fast.py --apply` to insert the links.
Set `GRAPHDB_URL` and `GRAPHDB_REPOSITORY` if you use a custom URL or repository ID.
