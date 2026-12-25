# Licensing scope

The GetRich **client** is available under the GNU General Public License, version 3 only (GPL-3.0-only): [full license](docs/notices/GPL-3.0.txt).

This grant covers the GetRich-owned source code of the Web application in `app/frontend/`, the Windows desktop application and its native bridge, local storage and updater in `app/desktop/`, and authored code and build/interface definitions shared with the client insofar as they are needed as its Corresponding Source. This includes the checked-in client API contracts, root package/workspace and lockfile build definitions, and the relevant client build, code-generation and installation scripts. The grant applies to the client source in this release, including the integrated password-manager worker. It does not change the original license or ownership of any third-party work.

The separately running GetRich backend server and its implementation under `app/backend/` are not relicensed by this client grant. The server communicates with the client through the HTTP/API boundary; any further license requirements of a specific combined distribution must be evaluated on its actual contents. The client grant also does not authorize use of unrelated source, commercial material, private data, or third-party trademarks.

Third-party components, code, fonts, artwork and services retain their applicable copyright and license terms as recorded in [Third-party notices](docs/notices/BRICKLANE-THIRD-PARTY.md), [brand provenance](docs/brands.md) and the source and dependency license files. Independent asset terms are not replaced by the client software license. The pinned Bitwarden internal password-manager SDK is the GPL-3.0 open-source artifact, not the commercial SDK. See [client source and build information](docs/notices/GETRICH-CLIENT-SOURCE.md) for source availability, precise upstream version, dependency and release requirements.

Nothing in this notice grants trademark rights. No license to use trademarks or third-party materials beyond their respective terms is implied.
