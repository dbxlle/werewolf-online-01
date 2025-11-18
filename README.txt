WaewUf - Minimal game demo (server + client)

How to run locally:
1. Server:
   cd server
   npm install
   node server.js
   (server listens on port 3000)

2. Client:
   open client/index.html in your browser.
   By default the client connects to http://localhost:3000

Notes:
- This is a proof-of-concept implementation (in-memory, not production ready).
- Roles are simple and stored in server/roles.json.
- Timers are basic: night=120s, day chat=120s, voting=30s.
- You can extend UI and server as needed.
