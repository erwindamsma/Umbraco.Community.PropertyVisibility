#!/usr/bin/env bash
# Fails when the committed JSON schemas of the package differ from what the options model generates now.
# Uses the generator built by build.sh (--no-build: a rebuild with other global properties would rerun the client build).
#
#   bash build/ci/schema-check.sh
source "$(dirname "${BASH_SOURCE[0]}")/common.sh"

group "JSON schema drift check"
# The build's properties select the Umbraco major, and with it the target framework whose output runs (dotnet run
# spells -p:Name=Value as --property:Name=Value).
run dotnet run --project "$SCHEMA_GENERATOR_DIR" -c "$CONFIGURATION" --no-build \
	"${msbuild_properties[@]/#-p:/--property:}" -- --out "$PACKAGE_DIR" --check
end_group
