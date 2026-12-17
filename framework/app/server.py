"""Flask UI + safe GraphDB RDF API with automatic DEMO MODE fallback."""
import logging
import os

from flask import Flask, jsonify, render_template, request

from graphdb_store import (
    GraphDBConflict,
    GraphDBStore,
    GraphDBUnavailable,
    GraphDBRejected
)
from rdf_mapper import graphs_from_state

app = Flask(__name__)
app.config["MAX_CONTENT_LENGTH"] = 4 * 1024 * 1024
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


if __name__ == "__main__":
    app.run(host="127.0.0.1", port=8080, debug=False)
