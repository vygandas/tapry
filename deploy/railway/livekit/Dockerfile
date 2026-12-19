# LiveKit (the live call) and coturn (the relay browsers reach it through) in one container, for
# Railway: a host with no inbound UDP, only HTTPS and one TCP proxy. start.sh says how they fit.
# Build: docker build -t tapry/tapry-livekit-railway deploy/railway/livekit
FROM livekit/livekit-server:v1.13.11 AS livekit

FROM coturn/coturn:4.19.2-alpine3.24
USER root
# The image's turnserver carries a permission for ports below 1024, and won't start at all on a
# host that gives containers none. A plain copy (first on the PATH) doesn't have it or need it.
RUN cp /usr/bin/turnserver /usr/local/bin/turnserver
COPY --from=livekit /livekit-server /usr/local/bin/livekit-server
COPY --chmod=755 start.sh /usr/local/bin/start.sh
USER nobody:nogroup
EXPOSE 7880 3478
# Replaces an entry point that looks up the public address through outside services.
ENTRYPOINT ["/usr/local/bin/start.sh"]
