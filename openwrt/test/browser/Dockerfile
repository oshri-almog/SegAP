# Headless Chromium + puppeteer-core for check-luci.sh (built once, cached by Docker).
FROM node:22-alpine
RUN apk add --no-cache chromium font-noto
WORKDIR /app
RUN npm init -y >/dev/null && npm install --no-audit --no-fund puppeteer-core@23
ENV CHROMIUM=/usr/bin/chromium-browser
