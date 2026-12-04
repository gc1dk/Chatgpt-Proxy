# AI Gateway — optional headed login image for the Docker stack.
#
# Build the normal image first (docker compose build gateway), then run the
# login profile. This image adds Xvfb and x11vnc on top of the gateway image so
# a real Chromium window can be seen over an SSH tunnel.

FROM ai-gateway:local

USER root

RUN apt-get update -y \
    && apt-get install -y --no-install-recommends xvfb x11vnc xauth \
    && rm -rf /var/lib/apt/lists/*

COPY vps/login-entrypoint.sh /usr/local/bin/ai-gateway-login
RUN chmod 0755 /usr/local/bin/ai-gateway-login

USER node
ENV DISPLAY=:99 \
    HEADED=1

EXPOSE 5900

ENTRYPOINT ["/usr/local/bin/ai-gateway-login"]
