"""Offline roundtrip test for GraphDB RDF adapter (no GraphDB container needed)."""
import json
import sys
import unittest
from copy import deepcopy
from pathlib import Path
from unittest.mock import patch

from rdflib import Dataset, Graph, Literal, URIRef
from rdflib.namespace import RDF, RDFS, XSD

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / "app"))
sys.path.insert(0, str(ROOT / "scripts"))
from rdf_mapper import (  # noqa: E402
    ACTIVE_GRAPH, CHECKPOINT_GRAPH, DCTERMS, QUDT, SOSA, STRESS,
    TIME, UNIT, graphs_from_state, iri, state_from_graphs,
)
from graphdb_store import GraphDBConflict, GraphDBStore, GraphDBUnavailable, GraphDBRejected  # noqa: E402
from migrate_timeline_fast import collect, make_insert, make_pairs, sparql_events  # noqa: E402

class FakeResponse:
    def __init__(self, text="", data=None, status_code=200):
        self.text = text
        self.data = data
        self.status_code = status_code
        self.ok = status_code < 400

    def json(self):
        return self.data


class FakeGraphDB:
    def __init__(self):
        self.dataset = Dataset()
        self.available = True
        self.repo_available = True

    def request(self, method, endpoint, **kwargs):
        import requests
        if not self.available:
            raise requests.ConnectionError("offline")
        if not self.repo_available:
            return FakeResponse(status_code=404)
        data = kwargs.get("data") or {}

        if isinstance(data, dict) and "query" in data:
            query = data["query"]
        if isinstance(data, dict) and "query" in data:
            import re
            query = data["query"].strip()
            if query == "ASK {}":
                return FakeResponse(data={"boolean": True})
            m = re.fullmatch(
                r"CONSTRUCT \{ \?s \?p \?o \} WHERE \{ GRAPH <([^>]+)> \{ \?s \?p \?o \} \}",
                query
            )
            if m:
                existing = self.dataset.graph(URIRef(m.group(1)))
                return FakeResponse(text=existing.serialize(format="turtle"))
        if (
            isinstance(data, bytes)
            and endpoint.endswith('/statements')
        ):
            if (
                kwargs.get('headers', {}).get('Content-Type')
                != 'application/sparql-update'
            ):
                return FakeResponse(
                    text='Unsupported MIME type',
                    status_code=415
                )

            self.dataset.update(
                data.decode('utf-8')
            )

            return FakeResponse()
        raise AssertionError("Unknown fake GraphDB HTTP request")


class RDFMapperTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.state = json.loads((ROOT / "tests" / "fixtures" / "demo_state.json").read_text())

    def test_all_demo_objects_roundtrip_as_RDF(self):
        graph, checkpoints = graphs_from_state(self.state)
        self.assertGreater(len(graph), 200)
        self.assertGreater(len(checkpoints), 100)
        restored = state_from_graphs(graph, checkpoints)
        self.assertEqual(restored["stimuli"], self.state["stimuli"])
        self.assertEqual(restored["reports"], self.state["reports"])
        self.assertEqual(restored["devices"], self.state["devices"])
        self.assertEqual(restored["experiments"], self.state["experiments"])
        self.assertEqual(graph.value(iri("stimuli", "ST-001"), STRESS.hasPlannedDuration).datatype, XSD.duration)
        self.assertEqual(str(graph.value(iri("stimuli", "ST-001"), STRESS.hasPlannedDuration)), "PT6M")
        self.assertIn((iri("devices", "DEV-001"), SOSA.hosts,
                       iri("devices", "DEV-001", "sensors", "SEN-001")), graph)
        self.assertTrue(any(p == QUDT.unit and o == UNIT.HZ for _, p, o in graph))
        self.assertTrue(any(p == TIME.hasBeginning for _, p, _ in graph))
        self.assertTrue(any(p == TIME.hasEnd for _, p, _ in graph))
        self.assertTrue(any(p == STRESS.postureValue and o == STRESS.Sitting for _, p, o in graph))
        self.assertEqual(checkpoints.value(iri("studies", "EXP-001", "participants", "P-001", "session"),
                                           STRESS.hasSessionStatus), STRESS.Complete)

    def test_optional_study_description_roundtrips_as_dublin_core(self):
        state = deepcopy(self.state)
        experiment = state["experiments"][0]
        study = iri("studies", experiment["id"])
        description = "Compare responses to two tasks.\nRecord the sequence and duration."
        experiment["description"] = description
        graph, checkpoints = graphs_from_state(state)
        self.assertEqual(graph.value(study, DCTERMS.description), Literal(description))
        self.assertEqual(state_from_graphs(graph, checkpoints)["experiments"], state["experiments"])

        experiment["description"] = "  "
        graph, checkpoints = graphs_from_state(state)
        self.assertIsNone(graph.value(study, DCTERMS.description))
        self.assertNotIn("description", state_from_graphs(graph, checkpoints)["experiments"][0])

    def test_every_stress_term_is_present_in_uploaded_ontology(self):
        ontology = Graph()
        ontology.parse(str(ROOT.parent / 'TRRRACED-O.ttl'), format='turtle')
        declared = {str(term) for term in ontology.subjects()}
        graph, checkpoints = graphs_from_state(self.state)
        for subject, predicate, obj in list(graph) + list(checkpoints):
            for term in (predicate, obj if isinstance(obj, URIRef) else None):
                if term is not None and str(term).startswith(str(STRESS)):
                    self.assertIn(str(term), declared)

    def test_open_intervention_and_open_posture_are_restored(self):
        state = deepcopy(self.state)
        participant = state["experiments"][0]["participants"][1]
        start = "2026-11-08T12:00:00.000Z"
        end = "2026-11-08T12:01:00.000Z"
        intro_end = "2026-11-08T12:01:30.000Z"
        stimulus_start = "2026-11-08T12:01:30.000Z"
        posture_start = "2026-11-08T12:01:40.000Z"
        participant["session"] = {
            "status": "in_progress", "startedAt": start, "endedAt": None,
            "next": "stimulus", "cyclesCompleted": 0,
            "intervals": [
                {"phase": "baseline", "startedAt": start, "endedAt": end,
                 "durationMs": 60000, "cycle": None, "stimulusId": None, "selfReportId": None},
                {"phase": "introduction", "startedAt": end, "endedAt": intro_end,
                 "durationMs": 30000, "cycle": 1, "stimulusId": None, "selfReportId": None},
            ],
            "active": {"phase": "stimulus", "startedAt": stimulus_start,
                       "cycle": 1, "stimulusId": "ST-002", "selfReportId": None},
            "annotations": [
                {"timestamp": posture_start, "startedAt": posture_start,
                 "endedAt": None, "durationMs": None, "kind": "posture", "value": "Sitting",
                 "phase": "stimulus", "cycle": 1, "afterCompletion": False},
            ],
        }
        g, c = graphs_from_state(state)
        out = state_from_graphs(g, c)
        self.assertEqual(out["experiments"][0]["participants"][1]["session"], participant["session"])

    def test_ethical_review_roundtrips_with_optional_pdf_and_links_sessions(self):
        state = deepcopy(self.state)
        experiment = state["experiments"][0]
        study_id = experiment["id"]
        protocol = iri("studies", study_id, "protocol")
        review = iri("studies", study_id, "ethical-review")
        session = iri("studies", study_id, "participants", "P-001", "session")

        for path in ("", "/api/ethical-review-files/" + "a" * 64 + ".pdf"):
            with self.subTest(pdf=bool(path)):
                experiment["ethicalReview"] = {"pdfPath": path}
                active, checkpoints = graphs_from_state(state)
                self.assertIn((protocol, DCTERMS.references, review), active)
                self.assertIn((review, RDF.type, STRESS.EthicalReview), active)
                self.assertIn((session, STRESS.hasEthicalReview, review), active)
                self.assertIn((session, STRESS.hasEthicalReview, review), checkpoints)
                self.assertEqual(active.value(review, DCTERMS.references),
                                 Literal(path, datatype=XSD.anyURI) if path else None)
                self.assertEqual(state_from_graphs(active, checkpoints)["experiments"], state["experiments"])

        experiment["participants"] = []
        active, checkpoints = graphs_from_state(state)
        self.assertEqual(state_from_graphs(active, checkpoints)["experiments"], state["experiments"])

    def test_participant_information_and_session_confirmations_roundtrip(self):
        state = deepcopy(self.state)
        experiment = state["experiments"][0]
        study = iri("studies", experiment["id"])
        pdf_prefix = "/api/participant-information-files/"
        documents = {"briefing": pdf_prefix + "a" * 64 + ".pdf",
                     "debriefing": pdf_prefix + "b" * 64 + ".pdf"}
        participant = experiment["participants"][0]
        participant["session"].update(briefingCompleted=True, debriefingCompleted=True)
        participant["savedSession"].update(briefingCompleted=True, debriefingCompleted=False)
        session = iri("studies", experiment["id"], "participants", participant["id"], "session")
        ontology = Graph().parse(ROOT.parent / "TRRRACED-O.ttl", format="turtle")

        for selected in (documents, {"debriefing": documents["debriefing"]}, {}):
            with self.subTest(documents=tuple(selected)):
                experiment["participantInformation"] = selected
                active, checkpoints = graphs_from_state(state)
                self.assertEqual(len(set(active.objects(study, STRESS.hasParticipantInformation))), len(selected))
                for kind, pdf_path in selected.items():
                    resource = iri("studies", experiment["id"], "participant-information", kind)
                    class_iri = STRESS[kind.capitalize()]
                    self.assertIn((class_iri, RDFS.subClassOf, STRESS.ParticipantInformation), ontology)
                    self.assertIn((study, STRESS.hasParticipantInformation, resource), active)
                    self.assertIn((resource, RDF.type, class_iri), active)
                    self.assertEqual(active.value(resource, DCTERMS.references), Literal(pdf_path, datatype=XSD.anyURI))
                self.assertEqual(active.value(session, STRESS.briefingCompleted), Literal(True))
                self.assertEqual(active.value(session, STRESS.debriefingCompleted), Literal(True))
                self.assertEqual(checkpoints.value(session, STRESS.debriefingCompleted), Literal(False))
                restored = state_from_graphs(active, checkpoints)["experiments"][0]
                self.assertEqual(restored.get("participantInformation", {}), selected)
                self.assertEqual(restored["participants"], experiment["participants"])

    def test_timeline_relates_annotations_and_interventions_without_claiming_nonoverlap(self):
        active, checkpoints = graphs_from_state(self.state)
        session = iri("studies", "EXP-001", "participants", "P-001", "session")
        baseline = URIRef(str(session) + "/interventions/1")
        posture = URIRef(str(session) + "/annotations/1")
        introduction = URIRef(str(session) + "/interventions/2")
        debriefing = URIRef(str(session) + "/interventions/6")
        after_completion = URIRef(str(session) + "/annotations/4")
        for graph in (active, checkpoints):
            self.assertIn((baseline, STRESS.nextInTimeline, posture), graph)
            self.assertIn((posture, STRESS.previousInTimeline, baseline), graph)
            self.assertIn((posture, STRESS.nextInTimeline, introduction), graph)
            self.assertIn((debriefing, STRESS.nextInTimeline, after_completion), graph)
            self.assertIn((baseline, STRESS.precedesInTimeline, posture), graph)
            self.assertNotIn((baseline, TIME.before, posture), graph)
            self.assertEqual(len(list(graph.triples((None, STRESS.nextInTimeline, None)))), 9)

    def test_timeline_uses_stable_tie_breaks_and_timezone_normalization(self):
        state = deepcopy(self.state)
        session = state["experiments"][0]["participants"][0]["session"]
        # Both instants are 10:00 UTC despite distinct time-zone spellings.
        session["intervals"][0]["startedAt"] = "2026-11-07T11:00:00.000+01:00"
        session["annotations"].append({
            "kind": "comment", "timestamp": "2026-11-07T10:00:00.000Z",
            "value": "Simultaneous", "phase": "baseline", "cycle": None,
            "afterCompletion": False
        })
        graph, _ = graphs_from_state(state)
        sid = iri("studies", "EXP-001", "participants", "P-001", "session")
        annotation = URIRef(str(sid) + "/annotations/5")
        baseline = URIRef(str(sid) + "/interventions/1")
        self.assertIn((annotation, STRESS.nextInTimeline, baseline), graph)
        self.assertNotIn((baseline, STRESS.nextInTimeline, annotation), graph)

    def test_missing_timestamps_do_not_get_timeline_links(self):
        state = deepcopy(self.state)
        session = state["experiments"][0]["participants"][1]["session"]
        session["annotations"] = []
        graph, _ = graphs_from_state(state)
        sid = iri("studies", "EXP-001", "participants", "P-002", "session")
        self.assertFalse(list(graph.triples((sid, STRESS.nextInTimeline, None))))

    def test_timeline_backfill_matches_mapper_for_both_graphs(self):
        dataset = Dataset()
        active, checkpoints = graphs_from_state(self.state)
        temporal = (
            STRESS.nextInTimeline, STRESS.previousInTimeline,
            STRESS.precedesInTimeline, STRESS.followsInTimeline
        )
        for graph_uri, expected in ((ACTIVE_GRAPH, active), (CHECKPOINT_GRAPH, checkpoints)):
            with self.subTest(graph=graph_uri):
                graph = dataset.graph(graph_uri)
                for triple in expected:
                    if triple[1] not in temporal:
                        graph.add(triple)

                result = dataset.query(sparql_events(graph_uri)).serialize(format="json")
                rows = json.loads(result)["results"]["bindings"]
                pairs = make_pairs(collect(rows))
                self.assertEqual(len(pairs), 9)

                update = make_insert(graph_uri, pairs)
                dataset.update(update)
                self.assertEqual(set(graph), set(expected))
                dataset.update(update)
                self.assertEqual(set(graph), set(expected))

    def test_separate_baseline_report_roundtrip(self):
        state = deepcopy(self.state)
        experiment = state["experiments"][0]

        experiment["baselineReportId"] = "SR-001"

        participant = experiment["participants"][1]
        started = "2026-11-08T12:00:00.000Z"
        ended = "2026-11-08T12:01:00.000Z"

        participant["session"] = {
            "status": "in_progress",
            "startedAt": started,
            "endedAt": None,
            "next": "baselineSelfReport",
            "separateBaselineReport": True,
            "cyclesCompleted": 0,
            "active": None,
            "intervals": [{
                "phase": "baseline",
                "startedAt": started,
                "endedAt": ended,
                "durationMs": 60000,
                "cycle": None,
                "stimulusId": None,
                "selfReportId": None
            }],
            "annotations": []
        }

        graph, checkpoints = graphs_from_state(state)
        restored = state_from_graphs(graph, checkpoints)

        restored_experiment = restored["experiments"][0]
        restored_session = (
            restored_experiment["participants"][1]["session"]
        )

        self.assertEqual(
            restored_experiment["baselineReportId"],
            "SR-001"
        )

        self.assertEqual(
            restored_session,
            participant["session"]
        )

        self.assertEqual(
            restored_session["next"],
            "baselineSelfReport"
        )

    def test_rejects_free_text_duration_without_mutating_graphdb(self):
        state = deepcopy(self.state)
        state["stimuli"][0]["time"] = "6 min"
        with self.assertRaisesRegex(ValueError, "ISO 8601"):
            graphs_from_state(state)

    def test_graphdb_save_load_update_and_unrelated_graph_survival(self):
        fake = FakeGraphDB()
        store = GraphDBStore(url="http://fake-graphdb:7200", repo="trrraced")
        ontology_graph = URIRef('urn:test:ontology')
        fake.dataset.graph(ontology_graph).add((URIRef('urn:test:ontology'), RDF.type, URIRef('http://www.w3.org/2002/07/owl#Ontology')))
        with patch('graphdb_store.requests.request', fake.request):
            empty, revision = store.load()
            self.assertEqual(empty, {"stimuli": [], "reports": [], "devices": [], "experiments": []})
            revision = store.save(self.state, revision)
            loaded, read_revision = store.load()
            self.assertEqual(read_revision, revision)
            self.assertEqual(loaded["experiments"], self.state["experiments"])
            modified = deepcopy(loaded)
            modified["experiments"][0]["participants"][0]["session"]["annotations"].pop()
            revision = store.save(modified, read_revision)
            loaded, _ = store.load()
            self.assertEqual(loaded, modified)
            self.assertEqual(len(fake.dataset.graph(ontology_graph)), 1)
            with self.assertRaises(GraphDBConflict):
                store.save(self.state, read_revision)

    def test_missing_repository_is_not_treated_as_connected(self):
        fake = FakeGraphDB()
        fake.repo_available = False
        store = GraphDBStore(url="http://fake", repo="missing")
        with patch('graphdb_store.requests.request', fake.request):
            with self.assertRaises(GraphDBUnavailable):
                store.probe()
        fake.available = False
        with patch('graphdb_store.requests.request', fake.request):
            with self.assertRaises(GraphDBUnavailable):
                store.probe()


    def test_graphdb_idempotent_retry_after_lost_http_response(self):
        fake = FakeGraphDB()
        store = GraphDBStore(url="http://fake-graphdb:7200", repo="trrraced")
        with patch('graphdb_store.requests.request', fake.request):
            _, old_revision = store.load()
            new_revision = store.save(self.state, old_revision)
            self.assertEqual(store.save(self.state, old_revision), new_revision)

    def test_rejected_sparql_update_is_not_misclassified_as_offline(self):
        fake = FakeGraphDB()
        store = GraphDBStore(url="http://fake-graphdb:7200", repo="trrraced")
        with patch('graphdb_store.requests.request', fake.request):
            with self.assertRaises(GraphDBRejected):
                store._request(
                    'POST',
                    store.endpoint + '/statements',
                    data=b'INSERT DATA {}',
                    headers={'Content-Type': 'application/x-www-form-urlencoded'},
                )


if __name__ == "__main__":
    unittest.main()
