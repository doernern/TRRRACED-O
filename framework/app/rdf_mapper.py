"""TRRRACED-O RDF <-> prototype state mapping.

No opaque JSON blobs are written to GraphDB. Only application data is stored
in two named graphs; ontology and unrelated graphs are left untouched.
"""
from __future__ import annotations

import math
import re
from datetime import datetime, timezone
from decimal import Decimal, InvalidOperation
from urllib.parse import quote

from rdflib import Graph, Literal, Namespace, URIRef
from rdflib.namespace import DCTERMS, RDF, RDFS, XSD

STRESS = Namespace("https://www.w3id.org/TRRRACED-O#")
SOSA = Namespace("http://www.w3.org/ns/sosa/")
TIME = Namespace("http://www.w3.org/2006/time#")
QUDT = Namespace("http://qudt.org/schema/qudt/")
UNIT = Namespace("http://qudt.org/vocab/unit/")
DATA = "https://www.w3id.org/TRRRACED-O/data/"
ACTIVE_GRAPH = URIRef(DATA + "graphs/experiment-annotation")
CHECKPOINT_GRAPH = URIRef(DATA + "graphs/experiment-annotation-checkpoints")
ETHICAL_REVIEW_FILES_URL = "/api/ethical-review-files/"
PARTICIPANT_INFORMATION_FILES_URL = "/api/participant-information-files/"
STUDY_PDF_FILENAME = re.compile(r"[0-9a-f]{64}\.pdf")
PARTICIPANT_INFORMATION_TYPES = {"briefing": STRESS.Briefing, "debriefing": STRESS.Debriefing}
SESSION_CONFIRMATIONS = {
    "briefingCompleted": STRESS.briefingCompleted,
    "debriefingCompleted": STRESS.debriefingCompleted,
}

KIND_IRIS = {
    "baseline": STRESS.BaselineKind,
    "baselineSelfReport": STRESS.SelfReportKind,
    "introduction": STRESS.IntroductionKind,
    "stimulus": STRESS.StimulusKind,
    "selfReport": STRESS.SelfReportKind,
    "rest": STRESS.RestKind,
    "recovery": STRESS.RecoveryKind,
}

IRIS_TO_KIND = {
    value: key
    for key, value in KIND_IRIS.items()
    if key != "baselineSelfReport"
}
STATUS_IRIS = {"ready": STRESS.Ready, "in_progress": STRESS.InProgress, "complete": STRESS.Complete}
IRIS_TO_STATUS = {value: key for key, value in STATUS_IRIS.items()}
POSTURES = {name: STRESS[name] for name in ("Sitting", "Walking", "Standing")}
IRIS_TO_POSTURE = {v: k for k, v in POSTURES.items()}
NEXT_PHASE = {
    "baseline": "introduction",
    "baselineSelfReport": "introduction",
    "introduction": "stimulus",
    "stimulus": "selfReport",
    "selfReport": "rest",
    "rest": "introduction",
    "recovery": "complete",
}
# Permits positive ISO 8601 day/time durations, not free text or negative values.
DURATION_RE = re.compile(r"^P(?:(?:\d+)D)?(?:T(?:(?:\d+)H)?(?:(?:\d+)M)?(?:(?:\d+(?:\.\d+)?)S)?)?$", re.I)


def iri(*parts):
    return URIRef(DATA + "resources/" + "/".join(quote(str(part), safe="") for part in parts))


def bind(graph):
    for name, ns in (("stress", STRESS), ("sosa", SOSA), ("time", TIME),
                     ("qudt", QUDT), ("unit", UNIT), ("dcterms", DCTERMS)):
        graph.bind(name, ns)
    return graph


def text(graph, subject, predicate, value):
    if value is not None and str(value).strip():
        graph.add((subject, predicate, Literal(str(value))))


def typed(graph, subject, predicate, value, dtype):
    if value is not None and value != "":
        graph.add((subject, predicate, Literal(value, datatype=dtype)))


def value(graph, subject, predicate, default=""):
    result = graph.value(subject, predicate)
    return str(result) if result is not None else default


def valid_study_pdf_path(path, prefix):
    return isinstance(path, str) and path.startswith(prefix) and bool(
        STUDY_PDF_FILENAME.fullmatch(path[len(prefix):])
    )


def decimal_literal(number):
    try:
        decimal = Decimal(str(number))
    except (InvalidOperation, ValueError):
        raise ValueError(f"Invalid numeric value: {number}") from None
    if not decimal.is_finite():
        raise ValueError("Numeric values must be finite.")
    # Canonical xsd:decimal lexical form avoids revision drift (32 vs 32.0)
    # when GraphDB or an RDF parser normalizes numeric literals.
    lexical = format(decimal, 'f')
    if '.' not in lexical:
        lexical += '.0'
    return Literal(lexical, datatype=XSD.decimal, normalize=False)


def add_quantity(graph, owner, predicate, quantity_iri, number, unit):
    if number is None or number == "":
        return
    graph.add((owner, predicate, quantity_iri))
    graph.add((quantity_iri, RDF.type, QUDT.QuantityValue))
    graph.add((quantity_iri, QUDT.numericValue, decimal_literal(number)))
    graph.add((quantity_iri, QUDT.unit, unit))


def get_quantity(graph, owner, predicate):
    node = graph.value(owner, predicate)
    if node is None:
        return None
    found = graph.value(node, QUDT.numericValue)
    return float(found) if found is not None else None


def add_time(graph, owner, start, end=None, *, point=False):
    if not start:
        return
    if point:
        instant = URIRef(str(owner) + "/instant")
        graph.add((owner, TIME.hasTime, instant))
        graph.add((instant, RDF.type, TIME.Instant))
        typed(graph, instant, TIME.inXSDDateTimeStamp, start, XSD.dateTimeStamp)
        return
    interval = URIRef(str(owner) + "/time")
    graph.add((owner, STRESS.hasTimeInterval, interval))
    graph.add((interval, RDF.type, TIME.Interval))
    for property_iri, direction, timestamp in (
        (TIME.hasBeginning, "beginning", start), (TIME.hasEnd, "end", end)
    ):
        if not timestamp:
            continue
        instant = URIRef(str(interval) + "/" + direction)
        graph.add((interval, property_iri, instant))
        graph.add((instant, RDF.type, TIME.Instant))
        typed(graph, instant, TIME.inXSDDateTimeStamp, timestamp, XSD.dateTimeStamp)


def read_time(graph, owner, *, point=False):
    if point:
        instant = graph.value(owner, TIME.hasTime)
        return (value(graph, instant, TIME.inXSDDateTimeStamp, None) if instant is not None else None, None)
    interval = graph.value(owner, STRESS.hasTimeInterval)
    if interval is None:
        return None, None
    out = []
    for predicate in (TIME.hasBeginning, TIME.hasEnd):
        instant = graph.value(interval, predicate)
        out.append(value(graph, instant, TIME.inXSDDateTimeStamp, None) if instant is not None else None)
    return tuple(out)


def _timeline_start(graph, record):
    """Return a UTC datetime for an OWL-Time interval start or point event."""
    timestamps = set()
    for predicate in (STRESS.hasTimeInterval, TIME.hasTime):
        for temporal_node in graph.objects(record, predicate):
            # An instantaneous annotation points straight to a time:Instant;
            # interventions and other timed records usually point to an interval.
            instant_nodes = [temporal_node]
            instant_nodes.extend(graph.objects(temporal_node, TIME.hasBeginning))
            for instant in instant_nodes:
                stamp = graph.value(instant, TIME.inXSDDateTimeStamp)
                if stamp is not None:
                    timestamps.add(str(stamp))
    if not timestamps:
        return None
    if len(timestamps) != 1:
        raise ValueError(f"Ambiguous start timestamp for {record}: {timestamps}")
    stamp = next(iter(timestamps))
    try:
        parsed = datetime.fromisoformat(stamp.replace("Z", "+00:00"))
    except (TypeError, ValueError) as exc:
        raise ValueError(f"Invalid timestamp for {record}: {stamp}") from exc
    if parsed.tzinfo is None:
        raise ValueError(f"Timestamp must include a timezone for {record}: {stamp}")
    return parsed.astimezone(timezone.utc)


def add_timeline_order(graph, session_node):
    """Persist immediate successor/predecessor relations across record types.

    A chronology is ordered by START time, then record IRI if timestamps tie.
    The session itself is excluded: it is the container of these records.
    Explicit direct precedes/follows edges work without OWL inference;
    graph-path + or transitive inference can give the full reachability.
    """
    records = set()
    for relation in (
        STRESS.hasIntervention,
        STRESS.hasAnnotationRecording,
        STRESS.hasSignalRecording,
        STRESS.hasSelfReport,
    ):
        records.update(graph.objects(session_node, relation))

    timed = []
    for record in records:
        start = _timeline_start(graph, record)
        if start is not None:
            timed.append((start, str(record), record))
    timed.sort()

    for (_, _, previous), (_, _, following) in zip(timed, timed[1:]):
        graph.add((previous, STRESS.nextInTimeline, following))
        graph.add((following, STRESS.previousInTimeline, previous))
        graph.add((previous, STRESS.precedesInTimeline, following))
        graph.add((following, STRESS.followsInTimeline, previous))



def duration_ms(start, end):
    if not start or not end:
        return None
    from datetime import datetime
    def iso(timestamp):
        return datetime.fromisoformat(timestamp.replace("Z", "+00:00"))
    return max(0, round((iso(end) - iso(start)).total_seconds() * 1000))


def session_uri(experiment_id, participant_id):
    return iri("studies", experiment_id, "participants", participant_id, "session")


def _add_session(graph, protocol, participant_uri, session_node, session):
    graph.add((protocol, STRESS.hasExperimentalSession, session_node))
    graph.add((session_node, RDF.type, STRESS.ExperimentalSession))
    graph.add((session_node, STRESS.hasParticipant, participant_uri))
    status = STATUS_IRIS.get(session.get("status", "ready"), STRESS.Ready)
    graph.add((session_node, STRESS.hasSessionStatus, status))

    for field, predicate in SESSION_CONFIRMATIONS.items():
        if field in session:
            if not isinstance(session[field], bool):
                raise ValueError(f"Session {field} must be a boolean.")
            typed(graph, session_node, predicate, session[field], XSD.boolean)

    if "separateBaselineReport" in session:
        typed(
            graph,
            session_node,
            STRESS.separateBaselineReport,
            bool(session["separateBaselineReport"]),
            XSD.boolean
        )

    add_time(
        graph,
        session_node,
        session.get("startedAt"),
        session.get("endedAt")
    )

    entries = list(session.get("intervals") or [])
    if session.get("active"):
        entries.append(session["active"])

    interventions = []
    cycles = set()
    for order, entry in enumerate(entries, 1):
        phase = entry.get("phase")
        if phase not in KIND_IRIS:
            raise ValueError(f"Unknown intervention kind: {phase}")
        phase_node = URIRef(str(session_node) + f"/interventions/{order}")
        interventions.append((phase_node, entry))
        graph.add((phase_node, RDF.type, STRESS.Intervention))
        graph.add((session_node, STRESS.hasIntervention, phase_node))
        graph.add((phase_node, STRESS.occursInSession, session_node))
        graph.add((phase_node, STRESS.isAppliedTo, participant_uri))
        graph.add((phase_node, STRESS.hasInterventionKind, KIND_IRIS[phase]))
        typed(graph, phase_node, STRESS.interventionOrder, order, XSD.positiveInteger)
        add_time(graph, phase_node, entry.get("startedAt"), entry.get("endedAt"))
        cycle = entry.get("cycle")
        if cycle:
            cycle = int(cycle)
            cycles.add(cycle)
            cycle_node = URIRef(str(session_node) + f"/cycles/{cycle}")
            graph.add((phase_node, STRESS.inStimulusCycle, cycle_node))
        if phase == "stimulus" and entry.get("stimulusId"):
            graph.add((phase_node, STRESS.usesStimulus, iri("stimuli", entry["stimulusId"])))
        if (
            phase in ("selfReport", "baselineSelfReport", "baseline")
            and entry.get("selfReportId")
        ):
            graph.add((
                phase_node,
                STRESS.administersInstrument,
                iri("reports", entry["selfReportId"])
            ))
        if entry is session.get("active"):
            graph.add((session_node, STRESS.activeIntervention, phase_node))

    for number in sorted(cycles):
        cycle_node = URIRef(str(session_node) + f"/cycles/{number}")
        graph.add((cycle_node, RDF.type, STRESS.StimulusCycle))
        graph.add((session_node, STRESS.hasStimulusCycle, cycle_node))
        typed(graph, cycle_node, STRESS.cycleNumber, number, XSD.positiveInteger)

    for index, annotation in enumerate(session.get("annotations") or [], 1):
        annotation_node = URIRef(str(session_node) + f"/annotations/{index}")
        kind = annotation.get("kind")
        graph.add((session_node, STRESS.hasAnnotationRecording, annotation_node))
        if kind == "comment":
            graph.add((annotation_node, RDF.type, STRESS.CommentAnnotation))
            graph.add((annotation_node, STRESS.annotationType, STRESS.Comment))
            text(graph, annotation_node, STRESS.commentText, annotation.get("value"))
            typed(graph, annotation_node, STRESS.afterCompletion,
                  bool(annotation.get("afterCompletion", False)), XSD.boolean)
            add_time(graph, annotation_node, annotation.get("timestamp"), point=True)
        elif kind == "posture":
            graph.add((annotation_node, RDF.type, STRESS.PostureAnnotation))
            graph.add((annotation_node, STRESS.annotationType, STRESS.Posture))
            posture = annotation.get("value")
            if posture not in POSTURES:
                raise ValueError(f"Unknown posture: {posture}")
            graph.add((annotation_node, STRESS.postureValue, POSTURES[posture]))
            add_time(graph, annotation_node,
                     annotation.get("startedAt") or annotation.get("timestamp"), annotation.get("endedAt"))
        else:
            raise ValueError(f"Unknown annotation type: {kind}")
        # The annotation is linked to the intervention in which it was created,
        # not every later phase overlapped by a long-running posture interval.
        annotation_timestamp = annotation.get("timestamp") or annotation.get("startedAt")
        for intervention_node, entry in interventions:
            if entry.get("phase") != annotation.get("phase") or entry.get("cycle") != annotation.get("cycle"):
                continue
            started = entry.get("startedAt")
            ended = entry.get("endedAt")
            if annotation_timestamp and started and started <= annotation_timestamp and (not ended or annotation_timestamp <= ended):
                graph.add((intervention_node, STRESS.hasAnnotation, annotation_node))
                break

    add_timeline_order(graph, session_node)


def graphs_from_state(state):
    if not isinstance(state, dict) or any(not isinstance(state.get(k), list) for k in ("stimuli", "reports", "devices", "experiments")):
        raise ValueError("State must contain stimuli, reports, devices and experiments arrays.")
    graph, checkpoints = bind(Graph()), bind(Graph())
    for stimulus in state["stimuli"]:
        subject = iri("stimuli", stimulus["id"])
        graph.add((subject, RDF.type, STRESS.Stimulus))
        text(graph, subject, DCTERMS.identifier, stimulus["id"])
        text(graph, subject, RDFS.label, stimulus.get("name"))
        text(graph, subject, DCTERMS.description, stimulus.get("description"))
        reference = stimulus.get("reference")

        if reference:
            reference = str(reference).strip()
            graph.add((
                subject,
                DCTERMS.references,
                URIRef(reference)
                if reference.startswith(("https://", "http://"))
                else Literal(reference)
            ))

        text(
            graph,
            subject,
            STRESS.hasLocation,
            stimulus.get("location")
        )

        if "buzzerEnabled" in stimulus:
            if not isinstance(stimulus["buzzerEnabled"], bool):
                raise ValueError(
                    "Stimulus buzzerEnabled must be a boolean."
                )

            typed(
                graph,
                subject,
                STRESS.buzzerEnabled,
                stimulus["buzzerEnabled"],
                XSD.boolean
            )

        planned = stimulus.get("time")
        if planned:
            if not DURATION_RE.fullmatch(str(planned)) or str(planned).upper() in ("P", "PT"):
                raise ValueError(f"Stimulus {stimulus['id']}: planned duration must be ISO 8601 (for example PT6M).")
            typed(graph, subject, STRESS.hasPlannedDuration, str(planned).upper(), XSD.duration)
        target = stimulus.get("target")
        if target:
            import hashlib
            target_node = iri("targets", hashlib.sha256(str(target).strip().encode()).hexdigest()[:20])
            graph.add((target_node, RDF.type, STRESS.Target))
            text(graph, target_node, RDFS.label, target)
            graph.add((subject, STRESS.targetsConstruct, target_node))

    for report in state["reports"]:
        subject = iri("reports", report["id"])
        graph.add((subject, RDF.type, STRESS.SelfReportInstrument))
        text(graph, subject, DCTERMS.identifier, report["id"])
        text(graph, subject, RDFS.label, report.get("name"))
        text(graph, subject, STRESS.hasSelfReportName, report.get("name"))
        text(graph, subject, STRESS.hasSelfReportReference, report.get("reference"))

    for device in state["devices"]:
        node = iri("devices", device["id"])
        graph.add((node, RDF.type, STRESS.Device))
        text(graph, node, DCTERMS.identifier, device["id"])
        text(graph, node, RDFS.label, device.get("name"))
        text(graph, node, DCTERMS.description, device.get("description"))
        for sensor in device.get("sensors") or []:
            sensor_node = iri("devices", device["id"], "sensors", sensor["id"])
            graph.add((sensor_node, RDF.type, SOSA.Sensor))
            graph.add((node, SOSA.hosts, sensor_node))
            text(graph, sensor_node, DCTERMS.identifier, sensor["id"])
            text(graph, sensor_node, RDFS.label, sensor.get("name"))
            text(graph, sensor_node, STRESS.sensorPlacement, sensor.get("placement"))
            add_quantity(graph, sensor_node, STRESS.samplingFrequency,
                         URIRef(str(sensor_node) + "/sampling-frequency"), sensor.get("samplingRateHz"), UNIT.HZ)

    for experiment in state["experiments"]:
        experiment_id = experiment["id"]
        study = iri("studies", experiment_id)
        protocol = iri("studies", experiment_id, "protocol")
        graph.add((study, RDF.type, STRESS.Study))
        graph.add((protocol, RDF.type, STRESS.StudyProtocol))
        graph.add((study, STRESS.hasStudyProtocol, protocol))
        text(graph, study, DCTERMS.identifier, experiment_id)
        text(graph, study, RDFS.label, experiment.get("name"))
        text(graph, study, DCTERMS.description, experiment.get("description"))
        text(graph, study, DCTERMS.creator, experiment.get("author"))
        text(graph, study, DCTERMS.subject, experiment.get("domain"))

        review = experiment.get("ethicalReview")
        review_node = None
        if review is not None:
            if not isinstance(review, dict):
                raise ValueError("Ethical review must be an object.")
            review_node = iri("studies", experiment_id, "ethical-review")
            graph.add((protocol, DCTERMS.references, review_node))
            graph.add((review_node, RDF.type, STRESS.EthicalReview))
            pdf_path = review.get("pdfPath", "")
            if pdf_path != "" and not valid_study_pdf_path(pdf_path, ETHICAL_REVIEW_FILES_URL):
                raise ValueError("Ethical review PDF must reference an uploaded file.")
            if pdf_path:
                typed(graph, review_node, DCTERMS.references, pdf_path, XSD.anyURI)

        participant_information = experiment.get("participantInformation", {})
        if not isinstance(participant_information, dict):
            raise ValueError("Participant information must be an object.")
        for kind, pdf_path in participant_information.items():
            if kind not in PARTICIPANT_INFORMATION_TYPES or not valid_study_pdf_path(
                pdf_path, PARTICIPANT_INFORMATION_FILES_URL
            ):
                raise ValueError("Briefing and debriefing PDFs must reference uploaded files.")
            information = iri("studies", experiment_id, "participant-information", kind)
            graph.add((study, STRESS.hasParticipantInformation, information))
            graph.add((information, RDF.type, PARTICIPANT_INFORMATION_TYPES[kind]))
            typed(graph, information, DCTERMS.references, pdf_path, XSD.anyURI)

        for stim_id in dict.fromkeys(experiment.get("stimulusIds") or []):
            graph.add((protocol, STRESS.definesStimulus, iri("stimuli", stim_id)))
        for report in experiment.get("selfReports") or []:
            graph.add((
                protocol,
                STRESS.offersSelfReportInstrument,
                iri("reports", report["id"])
            ))

        default_baseline_report = experiment.get("baselineReportId")

        if default_baseline_report:
            if default_baseline_report not in {
                report["id"]
                for report in experiment.get("selfReports") or []
            }:
                raise ValueError(
                    "Baseline self-report must be among "
                    "the experiment self-reports."
                )

            graph.add((
                protocol,
                STRESS.baselineSelfReportInstrument,
                iri("reports", default_baseline_report)
            ))
        for device in experiment.get("devices") or []:
            graph.add((protocol, STRESS.usesDevice, iri("devices", device["id"])))
        for link in experiment.get("reportLinks") or []:
            link_node = iri("studies", experiment_id, "report-links", link["stimulusId"], link["selfReportId"])
            graph.add((link_node, RDF.type, STRESS.StimulusReportLink))
            graph.add((protocol, STRESS.hasStimulusReportLink, link_node))
            graph.add((link_node, STRESS.linkStimulus, iri("stimuli", link["stimulusId"])))
            graph.add((link_node, STRESS.linkInstrument, iri("reports", link["selfReportId"])))

        for participant in experiment.get("participants") or []:
            participant_node = iri("studies", experiment_id, "participants", participant["id"])
            session_node = session_uri(experiment_id, participant["id"])
            graph.add((participant_node, RDF.type, STRESS.Participant))
            text(graph, participant_node, DCTERMS.identifier, participant["id"])
            text(graph, participant_node, RDFS.label, participant["id"])
            typed(graph, participant_node, STRESS.ageYears, participant.get("age"), XSD.positiveInteger)
            for key, predicate in (("gender", STRESS.gender), ("occupation", STRESS.occupation),
                                   ("hairDensity", STRESS.hairDensity), ("skinColor", STRESS.skinColorDescription)):
                text(graph, participant_node, predicate, participant.get(key))
            for key, predicate, unit, suffix in (("weightKg", STRESS.bodyMass, UNIT.KiloGM, "body-mass"),
                                                 ("heightCm", STRESS.bodyHeight, UNIT.CentiM, "body-height")):
                add_quantity(graph, participant_node, predicate, URIRef(str(participant_node) + "/" + suffix),
                             participant.get(key), unit)
            _add_session(graph, protocol, participant_node, session_node, participant.get("session") or {})
            if review_node is not None:
                graph.add((session_node, STRESS.hasEthicalReview, review_node))
            saved_at = participant.get("savedAt")
            if saved_at:
                typed(graph, session_node, STRESS.lastSavedAt, saved_at, XSD.dateTimeStamp)
            if participant.get("savedSession") is not None:
                _add_session(checkpoints, protocol, participant_node, session_node, participant["savedSession"])
                if review_node is not None:
                    checkpoints.add((session_node, STRESS.hasEthicalReview, review_node))
                if saved_at:
                    typed(checkpoints, session_node, STRESS.lastSavedAt, saved_at, XSD.dateTimeStamp)

    return graph, checkpoints


def _resources(graph, class_uri):
    return sorted(set(graph.subjects(RDF.type, class_uri)), key=str)


def _resource_id(graph, subject):
    return value(graph, subject, DCTERMS.identifier, str(subject).split("/")[-1])


def _read_session(graph, node):
    if (node, RDF.type, STRESS.ExperimentalSession) not in graph:
        return None
    status = IRIS_TO_STATUS.get(
        graph.value(node, STRESS.hasSessionStatus),
        "ready"
    )

    separate_literal = graph.value(
        node,
        STRESS.separateBaselineReport
    )

    separate = (
        bool(separate_literal.toPython())
        if separate_literal is not None
        else False
    )

    start, end = read_time(graph, node)
    interventions = []
    active_uri = graph.value(node, STRESS.activeIntervention)
    for phase_node in set(graph.objects(node, STRESS.hasIntervention)):
        phase = IRIS_TO_KIND.get(graph.value(phase_node, STRESS.hasInterventionKind))
        if not phase:
            continue
        started_at, ended_at = read_time(graph, phase_node)
        cycle_node = graph.value(
            phase_node,
            STRESS.inStimulusCycle
        )

        if phase == "selfReport" and cycle_node is None:
            phase = "baselineSelfReport"

        entry = {
            "phase": phase, "startedAt": started_at,
            "cycle": int(graph.value(cycle_node, STRESS.cycleNumber)) if cycle_node else None,
            "stimulusId": _resource_id(graph, graph.value(phase_node, STRESS.usesStimulus)) if graph.value(phase_node, STRESS.usesStimulus) else None,
            "selfReportId": _resource_id(graph, graph.value(phase_node, STRESS.administersInstrument)) if graph.value(phase_node, STRESS.administersInstrument) else None,
        }
        if ended_at:
            entry.update(endedAt=ended_at, durationMs=duration_ms(started_at, ended_at))
        order = graph.value(phase_node, STRESS.interventionOrder)
        interventions.append((int(order) if order is not None else 0, phase_node, entry))
    interventions.sort(key=lambda item: item[0])
    completed = [entry for _, phase_node, entry in interventions if phase_node != active_uri]
    active_entry = next((entry for _, phase_node, entry in interventions if phase_node == active_uri), None)
    cycles_completed = sum(1 for item in completed if item["phase"] == "rest" and item.get("endedAt"))
    next_phase = (
        "complete"
        if status == "complete"
        else (
            active_entry["phase"]
            if active_entry
            else (
                NEXT_PHASE.get(
                    completed[-1]["phase"],
                    "baseline"
                )
                if completed
                else "baseline"
            )
        )
    )

    # Legacy sessions continue directly with Introduction.
    # New sessions require the separately timed Self-report.
    if (
        not active_entry
        and status != "complete"
        and completed
        and completed[-1]["phase"] == "baseline"
        and separate
    ):
        next_phase = "baselineSelfReport"
    annotation_to_phase = {}
    for _, phase_node, entry in interventions:
        for annotation_node in graph.objects(phase_node, STRESS.hasAnnotation):
            annotation_to_phase[annotation_node] = (entry["phase"], entry["cycle"])

    annotations = []
    for annotation_node in set(graph.objects(node, STRESS.hasAnnotationRecording)):
        phase, cycle = annotation_to_phase.get(annotation_node, (None, None))
        if (annotation_node, RDF.type, STRESS.PostureAnnotation) in graph:
            began, finished = read_time(graph, annotation_node)
            annotation = {
                "timestamp": began, "startedAt": began, "endedAt": finished,
                "durationMs": duration_ms(began, finished), "kind": "posture",
                "value": IRIS_TO_POSTURE.get(graph.value(annotation_node, STRESS.postureValue), "Sitting"),
                "phase": phase, "cycle": cycle, "afterCompletion": False,
            }
        elif (annotation_node, RDF.type, STRESS.CommentAnnotation) in graph:
            timestamp, _ = read_time(graph, annotation_node, point=True)
            after = graph.value(annotation_node, STRESS.afterCompletion)
            annotation = {
                "timestamp": timestamp, "kind": "comment",
                "value": value(graph, annotation_node, STRESS.commentText),
                "phase": phase, "cycle": cycle,
                "afterCompletion": bool(after.toPython()) if after is not None else False,
            }
        else:
            continue
        try:
            sort_key = int(str(annotation_node).split("/")[-1])
        except ValueError:
            sort_key = 0
        annotations.append((sort_key, annotation))
    annotations.sort(key=lambda item: item[0])
    result = {
        "status": status,
        "startedAt": start,
        "endedAt": end,
        "next": next_phase,
        "active": active_entry,
        "intervals": completed,
        "annotations": [a for _, a in annotations],
        "cyclesCompleted": cycles_completed,
    }

    if separate_literal is not None:
        result["separateBaselineReport"] = separate

    for field, predicate in SESSION_CONFIRMATIONS.items():
        confirmation = graph.value(node, predicate)
        if confirmation is not None:
            result[field] = confirmation.toPython()

    return result


def state_from_graphs(graph, checkpoints):
    stimuli, reports, devices, experiments = [], [], [], []
    for s in _resources(graph, STRESS.Stimulus):
        target = graph.value(s, STRESS.targetsConstruct)
        stimulus = {
            "id": _resource_id(graph, s),
            "name": value(graph, s, RDFS.label),
            "description": value(graph, s, DCTERMS.description),
            "reference": value(graph, s, DCTERMS.references),
            "target": value(graph, target, RDFS.label) if target else "",
            "time": value(graph, s, STRESS.hasPlannedDuration),
            "location": value(graph, s, STRESS.hasLocation),
        }

        buzzer = graph.value(s, STRESS.buzzerEnabled)

        if buzzer is not None:
            stimulus["buzzerEnabled"] = bool(buzzer.toPython())

        stimuli.append(stimulus)
    for s in _resources(graph, STRESS.SelfReportInstrument):
        reports.append({"id": _resource_id(graph, s),
                        "name": value(graph, s, STRESS.hasSelfReportName) or value(graph, s, RDFS.label),
                        "reference": value(graph, s, STRESS.hasSelfReportReference)})
    for s in _resources(graph, STRESS.Device):
        sensors = []
        for sensor in sorted(set(graph.objects(s, SOSA.hosts)), key=str):
            sensors.append({"id": _resource_id(graph, sensor),
                            "name": value(graph, sensor, RDFS.label),
                            "placement": value(graph, sensor, STRESS.sensorPlacement),
                            "samplingRateHz": get_quantity(graph, sensor, STRESS.samplingFrequency)})
        devices.append({"id": _resource_id(graph, s), "name": value(graph, s, RDFS.label),
                        "description": value(graph, s, DCTERMS.description), "sensors": sensors})
    report_by_iri = {iri("reports", item["id"]): item for item in reports}
    device_by_iri = {iri("devices", item["id"]): item for item in devices}
    for study in _resources(graph, STRESS.Study):
        protocol = graph.value(study, STRESS.hasStudyProtocol)
        if protocol is None:
            continue
        experiment_id = _resource_id(graph, study)
        stimulus_ids = sorted(_resource_id(graph, s) for s in set(graph.objects(protocol, STRESS.definesStimulus)))
        selected_reports = [dict(report_by_iri[r]) for r in sorted(set(graph.objects(protocol, STRESS.offersSelfReportInstrument)), key=str) if r in report_by_iri]
        selected_devices = [dict(device_by_iri[d], sensors=[dict(s) for s in device_by_iri[d]["sensors"]])
                            for d in sorted(set(graph.objects(protocol, STRESS.usesDevice)), key=str) if d in device_by_iri]
        links = []
        for link in set(graph.objects(protocol, STRESS.hasStimulusReportLink)):
            s, r = graph.value(link, STRESS.linkStimulus), graph.value(link, STRESS.linkInstrument)
            if s is not None and r is not None:
                links.append({"stimulusId": _resource_id(graph, s), "selfReportId": _resource_id(graph, r)})
        links.sort(
            key=lambda item: (
                item["stimulusId"],
                item["selfReportId"]
            )
        )

        baseline_iri = graph.value(
            protocol,
            STRESS.baselineSelfReportInstrument
        )

        baseline_report_id = (
            _resource_id(graph, baseline_iri)
            if baseline_iri
            else None
        )

        participants = []
        for session_node in set(graph.objects(protocol, STRESS.hasExperimentalSession)):
            participant = graph.value(session_node, STRESS.hasParticipant)
            if participant is None:
                continue
            saved_at = value(graph, session_node, STRESS.lastSavedAt, None)
            participants.append({
                "id": _resource_id(graph, participant),
                "age": int(graph.value(participant, STRESS.ageYears) or 0),
                "gender": value(graph, participant, STRESS.gender),
                "occupation": value(graph, participant, STRESS.occupation),
                "weightKg": get_quantity(graph, participant, STRESS.bodyMass),
                "heightCm": get_quantity(graph, participant, STRESS.bodyHeight),
                "hairDensity": value(graph, participant, STRESS.hairDensity),
                "skinColor": value(graph, participant, STRESS.skinColorDescription),
                "session": _read_session(graph, session_node),
                "savedAt": saved_at,
                "savedSession": _read_session(checkpoints, session_node),
            })
        participants.sort(key=lambda p: p["id"])
        entry = {
            "id": experiment_id,
            "name": value(graph, study, RDFS.label),
            "author": value(graph, study, DCTERMS.creator),
            "domain": value(graph, study, DCTERMS.subject),
            "stimulusIds": stimulus_ids,
            "selfReports": selected_reports,
            "reportLinks": links,
            "devices": selected_devices,
            "participants": participants,
        }

        description = value(graph, study, DCTERMS.description)
        if description:
            entry["description"] = description

        if baseline_report_id is not None:
            entry["baselineReportId"] = baseline_report_id

        for review_node in graph.objects(protocol, DCTERMS.references):
            if (review_node, RDF.type, STRESS.EthicalReview) in graph:
                entry["ethicalReview"] = {"pdfPath": value(graph, review_node, DCTERMS.references)}
                break

        documents = {}
        for information in graph.objects(study, STRESS.hasParticipantInformation):
            pdf_path = value(graph, information, DCTERMS.references)
            for kind, class_iri in PARTICIPANT_INFORMATION_TYPES.items():
                if (information, RDF.type, class_iri) in graph and pdf_path:
                    documents[kind] = pdf_path
        if documents:
            entry["participantInformation"] = documents

        experiments.append(entry)
    experiments.sort(key=lambda e: e["id"])
    return {"stimuli": stimuli, "reports": reports, "devices": devices, "experiments": experiments}
