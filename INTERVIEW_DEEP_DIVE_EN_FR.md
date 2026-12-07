# CollabCRDT Studio — Principal Systems Architecture Deep Dive (EN / FR)

---

## Part I — English Edition

### 1. CRDTs vs. Operational Transformation (OT)

| Dimension | Operational Transformation (OT) | Conflict-Free Replicated Data Types (CRDTs) |
| :--- | :--- | :--- |
| **Core Mechanism** | Transforms incoming operation indices against concurrent operations (`transform(op1, op2)`). | Designs data structures whose merge/update operators form a mathematical join-semilattice or commutative monoid. |
| **Coordination Requirement** | Requires a central serialization server (or complex `TP2` puzzle proofs) to establish a canonical global order. | **Decentralized / Peer-to-Peer capable**. Any replica can accept offline writes and merge in any order. |
| **Correctness Proofs** | Notoriously subtle (`TP1` and `TP2` transformation properties often fail under arbitrary multi-peer topologies). | **Strong Eventual Consistency (SEC)**: If two replicas deliver the same set of updates, they are guaranteed to reach identical state. |
| **Offline & Split-Brain** | Long offline partitions accumulate large transform matrices and risk index drift. | Native local-first support: operations carry causal IDs (`ts@site`), not fragile integer offsets. |
| **Metadata Overhead** | Minimal persistent metadata per character once transformed. | Requires unique element identifiers and **tombstones** for deletions (mitigated via causal-stability GC). |

### 2. Sequence CRDTs: RGA (Replicated Growable Array) & LSEQ

In **CollabCRDT Studio**, collaborative text uses an **RGA** (`RGATextCRDT` in `web/js/crdt_text.js` and `crdt_verifier.py`):
- **Stable Anchors**: Instead of mutating integer positions (`insert(5, 'x')`), every character is assigned a globally unique ID `(lamportTs, siteId)` and anchored after an immutable predecessor `afterId` (starting from `0@__ROOT__`).
- **Deterministic Tie-Breaking**: When two peers concurrently insert after the same `afterId`, RGA scans rightward past existing siblings whose stamp `(existing.ts, existing.site) > (new.ts, new.site)` and inserts immediately before the first smaller stamp.
- **Why Lamport Clocks Prevent Interleaving Anomalies**: Because any causal descendant `C` of `A` obeys `C.ts > A.ts`, if `A > B` (meaning `B` sits right of `A`), then `C > A > B` by transitivity. Thus `C` always lands immediately after `A` and before `B`, independent of delivery order.
- **Collaborative Undo/Redo**: Instead of deleting nodes permanently or inventing non-commutative inverse transforms, each RGA node carries `(deleted, stateTs, stateSite)`. Local Undo of an insert emits a `text_delete` with a fresh `(ts, site)` stamp; Undo of a delete (or Redo of an insert) emits `text_restore`. Concurrent delete vs. restore resolves deterministically via `cmpStamp`.

### 3. LWW-Element-Set & Per-Field LWW Registers for Canvas

Diagram elements (`LWWCanvasCRDT` in `web/js/crdt_canvas.js`) combine two CRDT patterns:
1. **LWW-Element-Set (Membership)**:
   - Maintains `addSet[shapeId] = (ts, site)` and `removeSet[shapeId] = (ts, site)`.
   - An element is visible iff it exists in `addSet` and `(addStamp > removeStamp)` (or `removeSet` has no entry).
   - Because `(ts, site)` is globally unique, ties are impossible.
2. **Per-Field LWW Registers (State)**:
   - Storing the entire shape JSON in a single LWW register causes **lost updates**: if Peer A moves a box (`x, y`) while Peer B renames its `label`, whole-object LWW discards one peer's work.
   - Instead, each property (`kind`, `x`, `y`, `w`, `h`, `label`, `color`, `fromId`, `toId`) has its own independent LWW register `{ value, ts, site }`. Concurrent drag + rename merges **both** changes non-destructively!

### 4. Causal Consistency & the Delivery Holdback Buffer

Even though commutative CRDTs converge eventually, applying a `text_insert(afterId=X)` *before* `X` has arrived would violate structural causality.
- Every operation carries a **Vector Clock** `vc` capturing its causal past.
- On arrival at peer `P`, `receiveRemote(op)` checks:
  1. **Idempotency**: If `opId` was already seen or `op.vc[sender] <= P.vc[sender]`, drop immediately.
  2. **Causal Readiness**: `op.vc[sender] == P.vc[sender] + 1` AND for all `k != sender`, `P.vc[k] >= op.vc[k]`.
  3. **Structural Readiness**: `afterId` (for insert) or `targetId` (for delete/restore) exists in `P.text`.
- If not ready, the operation waits in `P.pending` (**Causal Holdback Buffer**) and is drained automatically in topological causal order once missing predecessors arrive.

### 5. Tombstone Garbage Collection (GC)

- **Why Naive Deletion Fails**: If Peer A physically splices a deleted character `T` out of its array immediately, and Peer B (partitioned) concurrently inserts `C` with `afterId = T`, Peer A will never be able to resolve `afterId = T` when Peer B reconnects!
- **Safe Causal-Stability GC**: A tombstone `T` can only be safely purged when:
  1. Every peer in the cluster has observed all operations up to a causal stability watermark `stableTs >= T.stateTs` (no in-flight or future op can reference `T` as `afterId` or `targetId`).
  2. `T` is not referenced by any active local `undoStack` / `redoStack` (`protectedIds`), unless undo history is also truncated past the watermark.
- `RGATextCRDT.collectGarbage(stableTs, protectedIds)` implements this exact safe compaction and is verified by `crdt_verifier.py` across 40 randomized trials.

---

## Partie II — Édition Française

### 1. CRDT vs. Operational Transformation (OT)

| Critère | Operational Transformation (OT) | CRDT (*Conflict-Free Replicated Data Types*) |
| :--- | :--- | :--- |
| **Principe** | Transforme les indices des opérations concurrentes (`transform(op1, op2)`). | Structure algébrique (demi-treillis ou monoïde commutatif) garantissant la convergence sans transformation. |
| **Coordination** | Nécessite un serveur central ordonnanceur (ou des preuves complexes `TP1/TP2`). | **Pair-à-pair & Local-First**. Chaque réplique accepte des écritures hors-ligne et fusionne dans n'importe quel ordre. |
| **Garantie Formelle** | Propriété `TP2` difficile à satisfaire en topologie maillée. | **Cohérence Éventuelle Forte (SEC)** : mêmes opérations livrées = état strictement identique. |
| **Hors-ligne / Split-Brain** | Fragile face aux longues partitions réseau (dérive d'indices). | Natif : les ancres utilisent des identifiants causaux immuables (`ts@site`), pas des indices entiers. |

### 2. CRDT Séquence : RGA et Annuler/Rétablir Collaboratif

Dans **CollabCRDT Studio**, l'éditeur de texte s'appuie sur un **RGA** (`RGATextCRDT`) :
- Chaque caractère possède un identifiant unique `(lamportTs, siteId)` et s'insère après une ancre immuable `afterId` (`0@__ROOT__` pour le début).
- En cas d'insertions concurrentes après le même `afterId`, les nœuds sont ordonnés de manière déterministe selon l'ordre total `(ts, site)` décroissant.
- Grâce à la monotonie de l'horloge de Lamport (`descendant.ts > parent.ts`), l'entrelacement indésirable est évité quel que soit l'ordre d'arrivée des paquets.
- Pour **Annuler / Rétablir (Undo/Redo)**, chaque nœud conserve `(deleted, stateTs, stateSite)`. Annuler une suppression génère une opération `text_restore` horodatée, permettant une résolution déterministe même en cas d'éditions concurrentes.

### 3. Canevas : LWW-Element-Set et Registres LWW par Champ

Pour le canevas d'architecture (`LWWCanvasCRDT`) :
- **Appartenance (`LWW-Element-Set`)** : Deux ensembles `addSet` et `removeSet` stockent le dernier `(ts, site)` d'ajout et de suppression. Une forme est visible si `addStamp > removeStamp`.
- **Propriétés (`Registres LWW par champ`)** : Au lieu d'écraser tout l'objet JSON lors d'une modification, chaque champ (`x`, `y`, `label`, `color`, etc.) possède son propre registre horodaté. Si Alpha déplace une boîte pendant que Bêta la renomme hors-ligne, la fusion conserve **à la fois** la nouvelle position et le nouveau nom.

### 4. Cohérence Causale & Tampon de Livraison (*Holdback Buffer*)

Un `text_insert(afterId=X)` ne peut pas être intégré avant que `X` n'existe localement. Chaque opération embarque une **horloge vectorielle (`vc`)**. À la réception :
1. Si `opId` est déjà vu ou `op.vc[sender] <= localVC[sender]`, le paquet est ignoré (idempotence).
2. Sinon, s'il manque des dépendances causales (`op.vc[k] > localVC[k]`), l'opération est placée dans le tampon `pending`.
3. Dès qu'une opération manquante arrive, `drainPending()` débloque en cascade toutes les opérations prêtes dans l'ordre causal exact.

### 5. Garbage Collection des Pierres Tombales (*Tombstones*)

Supprimer physiquement une pierre tombale trop tôt casserait toute insertion concurrente ancrée sur son `id`. Le nettoyage (`collectGarbage(stableTs, protectedIds)`) n'est autorisé que lorsque **tous les pairs** ont dépassé le seuil de stabilité causale `stableTs` (aucun paquet en transit ne référence la pierre tombale) et qu'aucune pile locale `Undo/Redo` ne la protège.
