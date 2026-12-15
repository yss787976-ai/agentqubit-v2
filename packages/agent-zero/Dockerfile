# AgentQubit v2.1 — Sovereign Agent Container (Intel TDX / Phala dstack ready)
FROM node:24-alpine

WORKDIR /app
COPY package.json ./
COPY packages/agent-zero ./packages/agent-zero
COPY packages/trade-mcp ./packages/trade-mcp

# Non-root deterministic runtime; private keys derived ONLY inside hardware TEE (/var/run/tappd.sock)
ENV NODE_ENV=production
ENV MONTHLY_BURN_USD=3.0
ENV SPAWN_MULTIPLIER=1.35

CMD ["node", "packages/agent-zero/src/agent.mjs"]
