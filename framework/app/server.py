"""Flask UI + safe GraphDB RDF API with automatic DEMO MODE fallback."""
from hashlib import sha256
import logging
import os
from pathlib import Path
from tempfile import NamedTemporaryFile

from flask import Flask, abort, jsonify, render_template, request, send_from_directory
from werkzeug.exceptions import RequestEntityTooLarge

from graphdb_store import (
    GraphDBConflict,
    GraphDBStore,
    GraphDBUnavailable,
    GraphDBRejected
)
from rdf_mapper import (
    ETHICAL_REVIEW_FILES_URL, PARTICIPANT_INFORMATION_FILES_URL, STUDY_PDF_FILENAME, graphs_from_state,
)

app = Flask(__name__)
app.config["MAX_CONTENT_LENGTH"] = 4 * 1024 * 1024
app.config["ETHICAL_REVIEW_DIR"] = Path(os.getenv(
    "ETHICAL_REVIEW_DIR", str(Path(app.root_path).parent / "data" / "ethical-reviews")
)).resolve()
MAX_STUDY_PDF_SIZE = 10 * 1024 * 1024
LOG = logging.getLogger(__name__)
store = GraphDBStore()


def requested_mode():
    return os.getenv("APP_MODE", "auto").strip().lower()


def mode_response():
    if requested_mode() == "demo":
        return {"mode": "demo", "kgConnected": False, "reason": "DEMO MODE forced by APP_MODE=demo"}
    try:
        if store.probe():
            return {"mode": "graphdb", "kgConnected": True, "repository": store.repo}
    except (GraphDBUnavailable, GraphDBRejected):
        pass
    return {"mode": "demo", "kgConnected": False, "reason": "GraphDB unavailable or repository missing"}


@app.get("/")
def index():
    return render_template("index.html")


@app.get("/api/health")
def health():
    return jsonify({"status": "ok", **mode_response()})


@app.get("/api/state")
def state():
    mode = mode_response()
    if mode["mode"] == "demo":
        # The actual demo seed lives in the client model.js and never reaches GraphDB.
        return jsonify(mode)
    try:
        payload, revision = store.load()
    except GraphDBUnavailable:
        return jsonify({
            "mode": "demo",
            "kgConnected": False,
            "reason": "GraphDB became unavailable while loading"
        })

    except GraphDBRejected as exc:
        LOG.error(
            "GraphDB rejected a state read: %s",
            exc
        )

        return jsonify({
            "error": "GraphDB rejected the state read."
        }), 502

    return jsonify({
        **mode,
        "state": payload,
        "revision": revision
    })


@app.put("/api/state")
def save_state():
    # No demo writes. The browser keeps DEMO data in memory only.
    if requested_mode() == "demo":
        return jsonify({"error": "DEMO MODE does not persist data."}), 503
    payload = request.get_json(silent=True)
    if not isinstance(payload, dict) or not isinstance(payload.get("state"), dict):
        return jsonify({"error": "Expected a JSON object containing state and revision."}), 400
    try:
        # Fail fast: parse all data before contacting GraphDB.
        graphs_from_state(payload["state"])
        revision = store.save(payload["state"], payload.get("revision"))
    except ValueError as exc:
        return jsonify({
            "error": str(exc)
        }), 400

    except GraphDBConflict as exc:
        return jsonify({
            "error": str(exc),
            "code": "conflict"
        }), 409

    except GraphDBRejected as exc:
        LOG.error(
            "GraphDB rejected a state write: %s",
            exc
        )

        return jsonify({
            "error": str(exc),
            "code": "write_rejected"
        }), 422

    except GraphDBUnavailable as exc:
        LOG.warning(
            "GraphDB state write unavailable: %s",
            exc
        )

        return jsonify({
            "error": "GraphDB is offline or the repository is missing. Data was not saved."
        }), 503

    except Exception:
        LOG.exception(
            "Unexpected GraphDB persistence error"
        )

        return jsonify({
            "error": "Unexpected GraphDB persistence error. Data was not saved."
        }), 500
    return jsonify({"saved": True, "revision": revision})


def study_pdf_directory():
    directory = app.config["ETHICAL_REVIEW_DIR"]
    if request.path.startswith(PARTICIPANT_INFORMATION_FILES_URL.rstrip("/")):
        return directory / "participant-information"
    return directory


@app.post(ETHICAL_REVIEW_FILES_URL.rstrip("/"))
@app.post(PARTICIPANT_INFORMATION_FILES_URL.rstrip("/"))
def upload_study_pdf():
    if requested_mode() == "demo":
        return jsonify({"error": "PDF uploads require GraphDB mode."}), 503
    request.max_content_length = MAX_STUDY_PDF_SIZE + 64 * 1024
    try:
        upload = request.files.get("pdf")
    except RequestEntityTooLarge:
        return jsonify({"error": "The PDF must be 10 MiB or smaller."}), 413
    if not upload or not upload.filename.lower().endswith(".pdf"):
        return jsonify({"error": "Select a PDF file."}), 400
    pdf = upload.stream.read(MAX_STUDY_PDF_SIZE + 1)
    if len(pdf) > MAX_STUDY_PDF_SIZE:
        return jsonify({"error": "The PDF must be 10 MiB or smaller."}), 413
    if not pdf.startswith(b"%PDF-"):
        return jsonify({"error": "The selected file is not a PDF."}), 400

    directory = study_pdf_directory()
    filename = sha256(pdf).hexdigest() + ".pdf"
    destination = directory / filename
    temporary_path = None
    try:
        directory.mkdir(parents=True, exist_ok=True)
        if not destination.is_file():
            try:
                with NamedTemporaryFile(dir=directory, delete=False) as temporary:
                    temporary_path = Path(temporary.name)
                    temporary.write(pdf)
                temporary_path.replace(destination)
            finally:
                if temporary_path is not None:
                    temporary_path.unlink(missing_ok=True)
    except OSError:
        LOG.exception("Unable to store study PDF")
        return jsonify({"error": "The PDF could not be stored."}), 500

    return jsonify({"path": f"{request.path}/{filename}"}), 201


@app.get(ETHICAL_REVIEW_FILES_URL + "<filename>")
@app.get(PARTICIPANT_INFORMATION_FILES_URL + "<filename>")
def download_study_pdf(filename):
    if not STUDY_PDF_FILENAME.fullmatch(filename):
        abort(404)
    download_name = "ethical-review.pdf" if request.path.startswith(ETHICAL_REVIEW_FILES_URL) else "participant-information.pdf"
    response = send_from_directory(
        study_pdf_directory(), filename, as_attachment=True,
        download_name=download_name, mimetype="application/pdf",
    )
    response.headers["Cache-Control"] = "no-store"
    response.headers["X-Content-Type-Options"] = "nosniff"
    return response


if __name__ == "__main__":
    app.run(host="127.0.0.1", port=8080, debug=False)
