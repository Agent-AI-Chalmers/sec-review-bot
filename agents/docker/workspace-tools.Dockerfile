FROM ghcr.io/joernio/joern:master AS joern

FROM mcr.microsoft.com/devcontainers/universal:6-noble

ENV PLAYWRIGHT_BROWSERS_PATH=/ms-playwright

RUN npm install -g playwright@1.66.1 \
    && playwright install --with-deps chromium

RUN npm install -g \
    @colbymchenry/codegraph@1.6.7 \
    @playwright/mcp@0.0.88

COPY --from=joern /opt/joern /opt/joern
ENV PATH="/opt/joern/joern-cli:${PATH}"
