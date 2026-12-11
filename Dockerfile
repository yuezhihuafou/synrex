FROM node:22-bookworm-slim

RUN apt-get update \
  && apt-get install -y --no-install-recommends git bash ca-certificates python3 build-essential \
  && rm -rf /var/lib/apt/lists/*

RUN corepack enable && corepack prepare pnpm@11.25.0 --activate

WORKDIR /app
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
RUN pnpm install --frozen-lockfile

COPY . .
RUN pnpm build

RUN useradd -m -s /bin/bash synrex \
  && mkdir -p /home/synrex/demo-workspace /home/synrex/.config/devspace /home/synrex/.local/share/devspace \
  && cp -r /app/examples/public-demo /home/synrex/demo-workspace/public-demo \
  && git -C /home/synrex/demo-workspace/public-demo init \
  && git -C /home/synrex/demo-workspace/public-demo config user.name "Synrex Demo" \
  && git -C /home/synrex/demo-workspace/public-demo config user.email "demo@synrex.local" \
  && git -C /home/synrex/demo-workspace/public-demo add -A \
  && git -C /home/synrex/demo-workspace/public-demo commit -m "init demo fixture" \
  && chown -R synrex:synrex /home/synrex /app

USER synrex
ENV HOME=/home/synrex
EXPOSE 7676

ENTRYPOINT ["node", "/app/dist/cli.js"]
CMD ["serve"]
