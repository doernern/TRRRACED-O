"""GraphDB SPARQL adapter; scoped to two dedicated named graphs."""
from __future__ import annotations

import hashlib
import logging
import os
from urllib.parse import quote

import requests
from rdflib import Graph

from rdf_mapper import (
    ACTIVE_GRAPH,
    CHECKPOINT_GRAPH,
    graphs_from_state,
    state_from_graphs,
)

LOG = logging.getLogger(__name__)


class GraphDBUnavailable(Exception):
    """The configured GraphDB repository is unreachable or missing."""


class GraphDBRejected(Exception):
    """GraphDB rejected the request; retrying without changing the request will not help."""


class GraphDBConflict(Exception):
    """The graph changed in another browser tab since the last read."""


class GraphDBStore:
    def __init__(
        self,
        url=None,
        repo=None,
        timeout=None
    ):
        self.url = (
            url
            or os.getenv(
                "GRAPHDB_URL",
                "http://localhost:7200"
            )
        ).rstrip("/")

        self.repo = (
            repo
            or os.getenv(
                "GRAPHDB_REPOSITORY",
                "trrraced"
            )
        )

        legacy_timeout = float(
            timeout
            or os.getenv(
                "GRAPHDB_TIMEOUT",
                "15"
            )
        )

        self.connect_timeout = float(
            os.getenv(
                "GRAPHDB_CONNECT_TIMEOUT",
                "2"
            )
        )

        self.read_timeout = legacy_timeout

        self.endpoint = (
            f"{self.url}/repositories/"
            f"{quote(self.repo, safe='')}"
        )

        self.auth = None

        if os.getenv("GRAPHDB_USER"):
            self.auth = (
                os.getenv("GRAPHDB_USER"),
                os.getenv(
                    "GRAPHDB_PASSWORD",
                    ""
                )
            )

    def _request(
        self,
        method,
        endpoint,
        **kwargs
    ):
        try:
            result = requests.request(
                method,
                endpoint,
                auth=self.auth,

                timeout=(
                    self.connect_timeout,
                    self.read_timeout
                ),

                **kwargs
            )

            if not result.ok:
                LOG.warning(
                    "GraphDB %s %s returned HTTP %s: %s",
                    method,
                    endpoint,
                    result.status_code,
                    result.text[:350]
                )

                if (
                    400 <= result.status_code < 500
                    and result.status_code != 404
                ):
                    raise GraphDBRejected(
                        f"GraphDB rejected request (HTTP {result.status_code})."
                    )

                raise GraphDBUnavailable(
                    f"GraphDB HTTP {result.status_code}"
                )

            return result

        except (
            requests.RequestException,
            ValueError
        ) as exc:
            LOG.warning(
                "GraphDB request failed: %s",
                exc
            )

            raise GraphDBUnavailable(
                "GraphDB is unreachable."
            ) from exc

    def probe(self):
        response = self._request(
            "POST",
            self.endpoint,
            data={
                "query": "ASK {}",
                "infer": "false"
            },
            headers={
                "Accept": "application/sparql-results+json"
            }
        )

        try:
            result = response.json()["boolean"]

            if not isinstance(result, bool):
                raise TypeError(
                    "Non-boolean ASK response"
                )

            return True

        except (KeyError, ValueError, TypeError) as exc:
            raise GraphDBUnavailable(
                "GraphDB repository returned an invalid SPARQL response."
            ) from exc

    def _get_graph(self, graph_uri):
        query = ("CONSTRUCT { ?s ?p ?o } WHERE { GRAPH <" + str(graph_uri) + "> { ?s ?p ?o } }")
        response = self._request("POST", self.endpoint, data={"query": query, "infer": "false"},
                                 headers={"Accept": "text/turtle"})
        graph = Graph()
        graph.parse(data=response.text, format="turtle")
        return graph

    def read_graphs(self):
        self.probe()
        try:
            return self._get_graph(ACTIVE_GRAPH), self._get_graph(CHECKPOINT_GRAPH)
        except Exception as exc:
            if isinstance(
                exc,
                (GraphDBUnavailable, GraphDBRejected)
            ):
                raise

            raise GraphDBUnavailable(
                "GraphDB returned invalid RDF."
            ) from exc

    @staticmethod
    def revision(graph, checkpoints):
        # RDF blank nodes are intentionally not used by the application mapper.
        combined = ("ACTIVE\n" + "\n".join(sorted(graph.serialize(format="nt").splitlines()))
                    + "\nCHECKPOINTS\n" + "\n".join(sorted(checkpoints.serialize(format="nt").splitlines())))
        return hashlib.sha256(combined.encode("utf-8")).hexdigest()

    def load(self):
        graph, checkpoints = self.read_graphs()
        return state_from_graphs(graph, checkpoints), self.revision(graph, checkpoints)

    def save(
        self,
        state,
        expected_revision
    ):
        graph, checkpoints = graphs_from_state(
            state
        )

        current_graph, current_checkpoints = (
            self.read_graphs()
        )

        existing_revision = self.revision(
            current_graph,
            current_checkpoints
        )

        new_revision = self.revision(
            graph,
            checkpoints
        )

        if expected_revision != existing_revision:
            if new_revision == existing_revision:
                return existing_revision

            raise GraphDBConflict(
                "The repository was changed elsewhere. "
                "Reload before overwriting data."
            )

        update = (
            f"CLEAR SILENT GRAPH <{ACTIVE_GRAPH}>;\n"
            f"CLEAR SILENT GRAPH <{CHECKPOINT_GRAPH}>;\n"

            f"INSERT DATA {{ "
            f"GRAPH <{ACTIVE_GRAPH}> {{\n"
            f"{graph.serialize(format='nt')}\n"
            f"}} "

            f"GRAPH <{CHECKPOINT_GRAPH}> {{\n"
            f"{checkpoints.serialize(format='nt')}\n"
            f"}} "
            f"}}"
        )

        self._request(
            "POST",
            self.endpoint + "/statements",
            data=update.encode("utf-8"),
            headers={
                "Content-Type": "application/sparql-update",
                "Accept": "text/plain"
            }
        )

        return new_revision