# CollabCRDT Studio (Version Française)

**CollabCRDT Studio** est un moteur collaboratif *local-first*, capable de fonctionner hors-ligne et multi-pairs, combinant un éditeur de document temps réel et un canevas de diagrammes d'architecture. Il repose sur un **Sequence CRDT (Replicated Growable Array / RGA)**, un **Last-Writer-Wins Element Set (LWW-Element-Set)** avec registres LWW par champ, des **horloges vectorielles (Vector Clocks)**, un **tampon de livraison causale**, et une gestion collaborative **Annuler / Rétablir (Undo/Redo)**.

Conçu selon une règle **zéro dépendance externe** :
- **Backend** : Bibliothèque standard Python 3 uniquement (`http.server.ThreadingHTTPServer`, `sqlite3`, `json`, `threading`, `queue`, `uuid`) sur `127.0.0.1:8201`.
- **Frontend** : HTML5, CSS3 et JavaScript ES6+ modulaire avec persistance locale `IndexedDB` (repli sur `localStorage`).

---

## Architecture du Projet

| Composant | Fichier | Rôle |
| :--- | :--- | :--- |
| Lanceur | [`run.py`](run.py) | Vérifie Python, lance optionnellement `--verify`, démarre le relais HTTP/SQLite sur `127.0.0.1:8201` |
| Serveur Relais & Snapshots | [`server.py`](server.py) | Sert `web/`, stocke et déduplique les opérations dans SQLite, diffuse via SSE, gère les snapshots |
| Fuzzer de Convergence | [`crdt_verifier.py`](crdt_verifier.py) | Implémentation Python de référence + fuzzer (`--self-test`) avec partitions et désordre réseau |
| CRDT Séquence (Texte) | [`web/js/crdt_text.js`](web/js/crdt_text.js) | `RGATextCRDT`, ordre total Lamport `(ts, site)`, pierres tombales, Undo/Redo, GC causal |
| CRDT Canevas | [`web/js/crdt_canvas.js`](web/js/crdt_canvas.js) | `LWWCanvasCRDT` (`addSet` / `removeSet` + registres LWW par champ) et détection de collision |
| Transport & Chaos | [`web/js/sync_transport.js`](web/js/sync_transport.js) | `CRDTPeerEngine`, tampon causal, `LocalPersistence` (IndexedDB), `AdversarialNetworkBus`, `BackendSyncClient` |
| Interface Studio | [`web/index.html`](web/index.html), [`web/css/style.css`](web/css/style.css), [`web/js/app.js`](web/js/app.js) | Simulateur multi-pairs (2–3 pairs), canevas interactif, scénarios de conflit, inspecteur CRDT |

---

## Démarrage Rapide

### 1. Exécuter les tests de convergence par fuzzing
```bash
python3 crdt_verifier.py --self-test
```
Exécute les suites déterministes ainsi que 40 campagnes aléatoires (partitions, désordre, paquets dupliqués, Undo/Redo et GC des pierres tombales) prouvant une convergence de **100 %**.

### 2. Lancer CollabCRDT Studio
```bash
python3 run.py --verify --open
```
Ou directement :
```bash
python3 run.py
```
Puis ouvrez **http://127.0.0.1:8201** dans votre navigateur.

---

## API HTTP du Relais (`127.0.0.1:8201`)

- `GET /api/health` — État du serveur, temps d'activité, nombre d'opérations et de snapshots.
- `GET /api/rooms/<room>/ops?since=<seq>` — Récupération incrémentale des opérations pour l'anti-entropie.
- `POST /api/rooms/<room>/ops` — Enregistrement idempotent (`UNIQUE(room_id, op_id)`) et diffusion SSE.
- `GET /api/rooms/<room>/snapshot` & `POST /api/rooms/<room>/snapshot` — Lecture et sauvegarde de snapshots SQLite.
- `GET /api/rooms/<room>/sse` — Flux *Server-Sent Events* temps réel.
- `POST /api/rooms/<room>/reset` — Réinitialisation de la salle `<room>`.

---

## Fonctionnalités Clés

1. **Simulateur multi-pairs (2 ou 3 pairs côte à côte)** : Édition concurrente sur Peer Alpha, Peer Beta et Peer Gamma.
2. **Contrôles réseau adverses par pair** :
   - **Online / Partitioned** : Isolez un pair pour simuler un *split-brain*, puis cliquez sur **Heal All & Flush**.
   - **Latence (0–1500ms)**, **Out-of-Order (désordre)** et **2x Dup (duplication)**.
3. **Inspecteur CRDT & Télémétrie** :
   - Visualisation du tampon de livraison causale (*Causal Holdback Buffer*), des nœuds RGA avec pierres tombales, de l'ensemble `LWW-Element-Set` et de la matrice de convergence par empreinte canonique.
