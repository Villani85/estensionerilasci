# Salesforce Release Manager Cockpit (estensione Chrome)

Questa estensione è una “derivazione” di Salesforce Inspector Reloaded con un tool in più: **Release Manager Cockpit**.

## Installazione (Chrome / Edge)

1. Scarica lo ZIP e scompattalo in una cartella.
2. Apri `chrome://extensions`
3. Attiva **Modalità sviluppatore**
4. Clicca **Carica estensione non pacchettizzata** e seleziona la cartella scompattata.

> Nota: ho rimosso `key` e `update_url` dal manifest per evitare conflitti con l’estensione originale.

## Come aprire il Cockpit

- Dalla popup dell’estensione: pulsante **Release Cockpit (GO/NO‑GO)**
- Oppure aggiungi una scorciatoia: `chrome://extensions/shortcuts` → comando `release-cockpit`

## Cosa fa (super pratico)

### 1) Pre‑Flight (GO/NO‑GO)
- Legge **Limits**
- Legge **Ultimi Apex Test Run** (Tooling)
- Legge **Ultimi Deploy** (Tooling)
- (Se disponibile) legge **ApexOrgWideCoverage**

### 2) Release Packet (carrello + package.xml)
- Ti costruisci un carrello dei metadata
- Genera e scarica **package.xml**
- Esporta un **Release Packet JSON** con:
  - Org info
  - Carrello
  - package.xml
  - Timestamp

### 3) Drift (base)
- Salvi uno snapshot (tipicamente su UAT)
- Apri PROD e confronti
- Oggi confronta **Flow attivi** (versione)

### 4) Log esportabili
- Log tecnici per API call / errori / permessi
- Esportazione JSON per debug e correzioni

## Errori tipici che aiuta a diagnosticare

- **401 Unauthorized** → sessione scaduta / token OAuth da rigenerare
- **403 Forbidden** → permessi insufficienti su Tooling API / API access control
- **Network error** → proxy / VPN / offline / blocchi di rete
- Deploy falliti → copia immediata `ErrorMessage` per ticket

## Predisposizione Agent locale (Python)

Nel Cockpit trovi la tab **Agent locale**.
L’estensione invia un POST a:

`POST {AGENT_URL}/api/release/retrieve_and_commit`

Payload (esempio):
```json
{
  "sfHost": "mydomain.my.salesforce.com",
  "apiVersion": "65.0",
  "cart": [{"type":"Flow","name":"UpdateQuotePaymentTerm"}],
  "note": "Richiesta da Release Manager Cockpit",
  "createdAt": "2026-02-13T..."
}
```

Per evitare problemi CORS, l’agent deve rispondere con header tipo:
`Access-Control-Allow-Origin: *`
