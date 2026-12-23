# Keep this on the runtime image's Debian release (trixie is Debian 13): the binary links
# against its glibc.
FROM docker.io/library/rust:1.100-trixie@sha256:df62ac7989cb1de3fe91497ed50fdb5148534baafcb75bdabef0a5f7b965f7a2 AS build

WORKDIR /src

COPY Cargo.toml Cargo.lock rustfmt.toml rust-toolchain.toml ./
COPY crates crates

# Cargo compares the dates of files, and another worktree can have filled the cache with newer ones.
# With `locked`, a build of another worktree waits, so that it cannot replace this binary.
RUN --mount=type=cache,target=/usr/local/cargo/registry \
    --mount=type=cache,target=/src/target,sharing=locked \
    find crates -name '*.rs' -exec touch {} + && \
    cargo build --release --locked --bin timba-bot && \
    install -D -m 0755 -t /out target/release/timba-bot

# Distroless: glibc, libgcc, CA roots and tzdata only. No shell or package manager, so an
# exploit gets no tools, and health checks must use the exec form.
FROM gcr.io/distroless/cc-debian13@sha256:d3060f1f46d2e4b2e11b5dfc1244df4402ec9f3e3cc2ecca5eae6bd1ee76890a

# The databases are here without BOT_DB_DIR, for example /app/games.sqlite.
WORKDIR /app

COPY --from=build /out/ /usr/local/bin/

EXPOSE 3000 3002

ARG VCS_REF=unknown
LABEL org.opencontainers.image.revision="${VCS_REF}"

# The health probe is `timba-bot healthcheck`.
CMD ["timba-bot", "serve"]
