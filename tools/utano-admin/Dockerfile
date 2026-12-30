FROM node:24-alpine
WORKDIR /app
COPY --chown=node:node package.json server.mjs access.mjs ./
COPY --chown=node:node public ./public
USER node
ENV PORT=8080
EXPOSE 8080
CMD ["node", "server.mjs"]
