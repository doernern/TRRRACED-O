"""Fast one-time TRRRACED-O timeline backfill for GraphDB.

Read one row per timed event, sort per session in Python, insert direct
chronological links in batches. Preview-only unless --apply is passed.
"""

import argparse
import os
from collections import defaultdict
from datetime import datetime, timezone
from urllib.parse import quote

import requests
from rdflib import URIRef

BASE = 'https://www.w3id.org/TRRRACED-O'
NS = BASE + '#'
GRAPH_URIS = (
    BASE + '/data/graphs/experiment-annotation',
    BASE + '/data/graphs/experiment-annotation-checkpoints',
)
PROPERTIES = (
    ('nextInTimeline', 'previousInTimeline'),
    ('precedesInTimeline', 'followsInTimeline'),
)


def timestamp(value):
    parsed = datetime.fromisoformat(value.replace('Z', '+00:00'))
    if parsed.tzinfo is None:
        raise ValueError(f'Timestamp missing time zone: {value}')
    return parsed.astimezone(timezone.utc)


def sparql_events(graph_uri):
    """No cross join or nested NOT EXISTS: linear retrieval of events."""
    return f'''PREFIX trr: <{NS}>
PREFIX time: <http://www.w3.org/2006/time#>
SELECT ?session ?event ?start WHERE {{
  GRAPH <{graph_uri}> {{
    VALUES ?relation {{
      trr:hasIntervention
      trr:hasAnnotationRecording
      trr:hasSignalRecording
      trr:hasSelfReport
    }}
    ?session ?relation ?event .
    {{
      ?event trr:hasTimeInterval/time:hasBeginning/time:inXSDDateTimeStamp ?start .
    }} UNION {{
      ?event time:hasTime/time:inXSDDateTimeStamp ?start .
    }}
  }}
}}'''


def collect(rows):
    """Return {session: [(UTC timestamp, record IRI), ...]}, no duplicates."""
    sessions = defaultdict(dict)
    for row in rows:
        session, event, start = (row[k]['value'] for k in ('session', 'event', 'start'))
        if row['session']['type'] != 'uri' or row['event']['type'] != 'uri':
            raise ValueError('Expected resource IRIs for sessions and events')
        parsed = timestamp(start)
        old = sessions[session].get(event)
        if old is not None and old != parsed:
            raise ValueError(f'Multiple start timestamps for {event}')
        sessions[session][event] = parsed
    return {
        session: sorted(((stamp, event) for event, stamp in events.items()),
                        key=lambda item: (item[0], item[1]))
        for session, events in sessions.items()
    }


def make_pairs(sessions):
    pairs = []
    for session in sorted(sessions):
        ordered = sessions[session]
        pairs.extend((a[1], b[1]) for a, b in zip(ordered, ordered[1:]))
    return pairs


def make_insert(graph_uri, pairs):
    lines = []
    for first, second in pairs:
        left, right = URIRef(first).n3(), URIRef(second).n3()
        for forward, backward in PROPERTIES:
            lines.append(f'{left} <{NS}{forward}> {right} .')
            lines.append(f'{right} <{NS}{backward}> {left} .')
    return f'INSERT DATA {{ GRAPH <{graph_uri}> {{\n' + '\n'.join(lines) + '\n} }'


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--apply', action='store_true', help='Insert timeline relations into GraphDB')
    parser.add_argument('--batch-size', type=int, default=100, help='Successor pairs per INSERT DATA')
    args = parser.parse_args()
    if args.batch_size < 1:
        parser.error('--batch-size must be >= 1')

    url = os.getenv('GRAPHDB_URL', 'http://localhost:7200').rstrip('/')
    repo = os.getenv('GRAPHDB_REPOSITORY', 'trrraced')
    endpoint = f'{url}/repositories/{quote(repo, safe="")}'
    user = os.getenv('GRAPHDB_USER')
    auth = (user, os.getenv('GRAPHDB_PASSWORD', '')) if user else None
    http = requests.Session()
    http.auth = auth

    # Validate and plan both graphs before writing anything.
    plans = []
    for graph_uri in GRAPH_URIS:
        response = http.post(
            endpoint,
            data={'query': sparql_events(graph_uri), 'infer': 'false'},
            headers={'Accept': 'application/sparql-results+json'},
            timeout=(5, 120),
        )
        response.raise_for_status()
        sessions = collect(response.json()['results']['bindings'])
        pairs = make_pairs(sessions)
        plans.append((graph_uri, sessions, pairs))
        print(f'\n{graph_uri}')
        print(f'  Sessions: {len(sessions)}')
        print(f'  Timed events: {sum(len(items) for items in sessions.values())}')
        print(f'  Direct NEXT links: {len(pairs)}')
        for first, second in pairs[:3]:
            print(f'  Preview: {first}  ->  {second}')

    if not args.apply:
        print('\nPREVIEW ONLY. No data was changed. Run with --apply after backup.')
        return

    for graph_uri, _sessions, pairs in plans:
        for offset in range(0, len(pairs), args.batch_size):
            chunk = pairs[offset:offset + args.batch_size]
            update = make_insert(graph_uri, chunk)
            response = http.post(
                endpoint + '/statements',
                data={'update': update},
                timeout=(5, 120),
            )
            response.raise_for_status()
            print(f'Wrote {min(offset + len(chunk), len(pairs))}/{len(pairs)} '
                  f'NEXT links in {graph_uri.rsplit("/", 1)[-1]}')
    print('\nCompleted. Only timeline edges were inserted; existing data was not cleared.')


if __name__ == '__main__':
    main()
