FROM node:24-alpine
WORKDIR /opt/nightwatch
COPY package.json ./
COPY lib/ lib/
COPY server/ server/
ENV NIGHTWATCH_HOST=0.0.0.0 NIGHTWATCH_PORT=3191 NIGHTWATCH_DIR=/data
RUN mkdir /data && chown node:node /data
USER node
VOLUME /data
EXPOSE 3191
CMD ["node", "server/index.js"]
