# Installs the packed tarball in this directory (npm pack),
# or @mx-forwarder/cli@$CLI_VERSION from npm when CLI_VERSION is set.
FROM node:22-alpine

ARG CLI_VERSION=
# package.json is always there, so the COPY works without a tarball.
COPY package.json *.tgz /tmp/cli/
RUN set -eu; \
    tgz="$(ls /tmp/cli/*.tgz 2>/dev/null || true)"; \
    if [ "$(printf '%s\n' "$tgz" | grep -c .)" -gt 1 ]; then echo "More than one tarball in the build context" >&2; exit 1; fi; \
    if [ -n "$CLI_VERSION" ]; then pkg="@mx-forwarder/cli@$CLI_VERSION"; \
    elif [ -n "$tgz" ]; then pkg="$tgz"; \
    else echo "No tarball in the build context and no CLI_VERSION" >&2; exit 1; fi; \
    npm install -g --omit=dev --no-audit --no-fund "$pkg"; \
    rm -rf /tmp/cli /root/.npm

USER node
EXPOSE 1025
ENTRYPOINT ["mxf", "smtp", "--host", "0.0.0.0", "--port", "1025"]
