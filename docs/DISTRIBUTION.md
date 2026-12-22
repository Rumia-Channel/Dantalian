# Distribution compliance

## Browser EPUB conversion (`narou_epub_wasm`)

Dantalian's optional browser EPUB conversion uses the GPL-3.0-only
`narou_epub_wasm` artifact (AozoraEpub3_Lite + narou.rs converter wasm) from
narou.rs. The generated wasm-bindgen loader is vendored at
`static/js/vendor/narou-epub-wasm.js`; its license and corresponding source
information are distributed at `static/licenses/narou-epub-wasm-LICENSE.md`
and `static/licenses/narou-epub-wasm-SOURCE.txt` (served under `/licenses/`).
Do not remove these notices from binary, static, or hosted distributions. The
setting is disabled by default (`narou.browser_epub=false`).

Dantalian includes `fdk-aac-rust`, a **Third-Party Modified Version of the
Fraunhofer FDK AAC Codec Library for Android** (pure Rust port). This project
is not an official Fraunhofer project and is not endorsed by Fraunhofer. Every
distributor is responsible for reading and complying with the complete license
in [`NOTICE`](../NOTICE). This document is operational guidance and is not a
replacement for that license.

## Source distributions

Every source distribution must include, without alteration:

- [`NOTICE`](../NOTICE), containing the complete FDK AAC software license;
- [`README.md`](../README.md), containing the dated prominent modification
  notice, modified-version name, summary of changes, and patent warning;
- [`MODULE_LICENSE_FRAUNHOFER`](../MODULE_LICENSE_FRAUNHOFER), retained as
  licensing metadata.

The source distribution must also include the Rust codec source and all
Dantalian modifications that are distributed with the application. Do not
represent the modified codec as an official Fraunhofer release.

## Build and source availability

`fdk-aac-rust` is a pure Rust crate with no C/C++ FFI dependency, so a C/C++
compiler is not required. For reproducible releases, retain the resolved
`fdk-aac-rust` version in `Cargo.lock`.

## Binary distributions

If Dantalian is distributed as a binary, package, container, or hosted service
whose distribution includes the AAC codec, provide all of the following to each
recipient where applicable:

1. the complete `NOTICE` text in the accompanying documentation or materials;
2. a free-of-charge copy of the complete corresponding source code for
   `fdk-aac-rust` and all distributed modifications, using an offer and delivery
   method that recipients can actually access;
3. the prominent modified-version name and dated change notice;
4. no use of the Fraunhofer name to endorse or promote the modified version;
5. no copyright license fee charged for use, copying, or distribution of the
   codec or its modifications.

Record the exact `fdk-aac-rust` version for each binary release. A link to a
moving branch is not an adequate record of corresponding source.

## Patent rights

The FDK AAC software license grants no express or implied patent license.
Distribution or use of an AAC encoder or decoder may require authorization from
applicable patent owners or a licensing administrator. Copyright-license
compliance does not establish patent clearance for any product, territory, or
use case.

## Encoder status

An earlier release of `fdk-aac-rust` (crates.io v0.2.3) had a bitstream scaling
defect that produced silent decoded PCM. Dantalian pins the fixed fork
`Rumia-Channel/fdk-aac-rust` (see [`Cargo.toml`](../Cargo.toml) and
[`docs/FDK_AAC_RUST_HANDOFF.md`](FDK_AAC_RUST_HANDOFF.md)) and verifies audible
AAC round-trip output in `cargo test --lib audio_codec`.

## Review checklist

Before publishing a release that includes AAC support, confirm:

- `NOTICE` is present and unchanged;
- `MODULE_LICENSE_FRAUNHOFER` is present;
- the README notice includes the modification date and modified-version name;
- the corresponding Rust codec source is available to recipients;
- the exact dependency version is recorded;
- no product documentation implies Fraunhofer endorsement;
- patent clearance has been reviewed for the intended distribution and use.
