#!/usr/bin/env bash
set -euo pipefail

stack exec site build
firebase deploy
