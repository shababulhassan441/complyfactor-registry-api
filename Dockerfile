FROM alpine:3.22

RUN apk add --no-cache nodejs && mkdir /data && chown nobody /data

WORKDIR /app
COPY package.json server.mjs ./
COPY lib/registries.mjs lib/

ENV HOST=0.0.0.0 PORT=3010 DATA_DIR=/data

USER nobody
EXPOSE 3010
CMD ["node", "server.mjs"]
