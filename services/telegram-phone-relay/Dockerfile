FROM node:22-alpine
WORKDIR /app
COPY --chown=node:node services/telegram-phone-relay/relay.mjs ./relay.mjs
COPY --chown=node:node services/telegram-phone-relay/index.mjs ./index.mjs
USER node
ENV PORT=8080
EXPOSE 8080
CMD ["node", "index.mjs"]
