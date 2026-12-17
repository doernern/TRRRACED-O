# RDF / GraphDB contract (implemented)

See the [framework README](../README.md) for setup, tests, and the timeline backfill.

## Current contract

- Browser UI calls Flask, never GraphDB directly.
- `GET /api/state` chooses `graphdb` when repository is available and `demo`
  otherwise; it never copies demo seed into GraphDB implicitly.
- `PUT /api/state` takes `{ state, revision }` and writes RDF; never JSON blobs.
- `app/rdf_mapper.py` uses `https://www.w3id.org/TRRRACED-O#` vocabulary,
  `/data/resources/...` instance IRIs, OWL-Time intervals, SOSA sensor
  platforms, and QUDT values with explicit units.
- Live state and checkpoint state use separate named graphs. Data in other
  named graphs and the imported ontology remain intact.
- A configured ethical review is an `EthicalReview` referenced by its study
  protocol through `dcterms:references`. The protocol's sessions use
  `hasEthicalReview` to link to the same review. An optional PDF is represented
  by its application path as an `xsd:anyURI` value of `dcterms:references` on
  the review. The file lives in the web service's Docker volume.
- A study uses `hasParticipantInformation` to link to its `Briefing` and
  `Debriefing` documents. Both are subclasses of `ParticipantInformation`, with
  their PDF paths represented as `dcterms:references` values. The session itself
  stores `briefingCompleted` and `debriefingCompleted` as booleans. Checkpoints
  capture the values at the time of saving.
- Session status, active intervention and historical intervention order are
  represented explicitly; next phase, elapsed duration and completed-cycle
  count are derived upon load.
- Demo memory and real persistence modes share the same UI and workflow.
- Optimistic revisions detect common conflicting edits; this is not a
  production-grade transaction isolation mechanism.

## Unimplemented capture streams

Raw SOSA observations, complete self-report responses, authorization, and
production audit/retention policies are not part of the current UI.
