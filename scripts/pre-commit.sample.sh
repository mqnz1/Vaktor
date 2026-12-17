#!/bin/sh
# Atualiza o bloco dinamico do README e faz stage apenas dele.
node scripts/sync-readme.mjs || exit 1
git add README.md
