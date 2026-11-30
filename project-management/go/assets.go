package main

import "embed"

// assets/ holds the staged copies of examples/shared/ and this domain's
// tour.json + xsql/, dropped there by scripts/stage-app-assets.sh from the app
// manifest's buildCommand — ko ships only the binary, so in the app image
// these files ride inside it (extracted in init, see main.go). The committed
// .gitkeep is only a placeholder so the package compiles before the first pack.
//
//go:embed all:assets
var assetsFS embed.FS
