# TRRRACED-O

[![Format](https://img.shields.io/badge/Format-JSON_LD-blue.svg)](https://doernern.github.io/TRRRACED-O/documentation/ontology.jsonld) [![Format](https://img.shields.io/badge/Format-RDF/XML-blue.svg)](https://doernern.github.io/TRRRACED-O/documentation/ontology.owl) [![Format](https://img.shields.io/badge/Format-N_Triples-blue.svg)](https://doernern.github.io/TRRRACED-O/documentation/ontology.nt) [![Format](https://img.shields.io/badge/Format-TTL-blue.svg)](https://doernern.github.io/TRRRACED-O/documentation/ontology.ttl)

TRRRACED-O is an ontology for the semantic representation and annotation of experimental studies in affective computing, with a particular focus on stress assessment. It provides a structured representation of study metadata, experimental protocols, interventions, participants, physiological recordings, self-reports, and timestamped annotations. Developed alongside a real-time annotation interface, TRRRACED-O supports the population of a knowledge graph during experimental sessions.

## Key Features

* Study metadata representation — Describe experimental studies, participants, devices, sensors, and ethical reviews.
* Experimental protocol modelling — Define reusable stimuli, target constructs, planned durations, and scientific references.
* Session-specific representation — Capture the actual execution of experimental protocols, including intervention sequences, durations, and deviations.
* Real-time annotation — Support timestamped annotations of body positions, task errors, unexpected events, and free-text observations.
* Temporal modelling — Represent instantaneous events and time intervals using OWL-Time.
* Physiological signal integration — Link sensor recordings to experimental sessions and temporally associated interventions and annotations.
* Self-report integration — Represent questionnaires, individual items, and participant responses in their experimental context.

## Annotation framework

The framework provides a browser interface for annotating experimental sessions
and saving them as RDF in GraphDB. [Setup and test instructions](framework/README.md).

## Documentation

An Ontology Specification Draft was automatically generated with the help of the WIDOCO wizard.

[![Documentation](https://img.shields.io/badge/Documentation-Ontology_Specification_Draft-blue.svg)](https://www.w3id.org/TRRRACED-O/)

## Visualization

[![Visualize with](https://img.shields.io/badge/Visualize_with-WebVowl-blue.svg)](https://doernern.github.io/TRRRACED-O/documentation/webvowl/index.html#)

## How to cite
If you want to use this ontology in your own research, please cite as:
```

```
If you are using a BiBTex-file, you can copy the following:
```

```

## License
All resources are licensed under Creative Commons Attribution-NonCommercial-ShareAlike 4.0 International.

[![License](https://img.shields.io/badge/License-https://creativecommons.org/licenses/by_nc_sa/4.0/-blue.svg)](https://creativecommons.org/licenses/by-nc-sa/4.0/)
