# Version-bound owner publication direction for 1.7.3

## Recorded release direction

On 2026-11-29 the owner directed this release in the current conversation:

> 把当前仓库  也就是我们的私有仓库 以现在为基准进行发布更新 1.7.3  然后在把干净的代码进行公开   详情可以查看我们的发布MD的相关文档   不要在私自改代码   现在的我已经进行了测试 没有问题  现在开始发布吧

After the release-preflight findings were reported, the owner replied:

> 开始

That follow-up authorizes the described release registration, material audit and
verification-compatibility work. Tested product implementation and asset bytes
remain unchanged. This record documents publication direction only. It does not
say that the owner supplied new permission evidence, explicitly acknowledged
ownership of every asset, or established third-party redistribution rights. No
such acknowledgement or legal clearance is inferred from the release instruction.

## Exact 1.7.3 scope and retained disclosures

The 50 historical files were compared byte-for-byte by SHA-256 with the fixed
1.7.1 and 1.7.2 scopes. Their original unresolved status, reason, evidence list and
hash are preserved. The new Google Gemini provider SVG is recorded separately as
`provider-logo-review-pending`: no source-asset license or redistribution evidence
was provided or located in this review. Its exact current bytes are retained; it
is not covered by the earlier 50-file direction and is not marked cleared.

The complete scope below contains these 51 exact files. All remain unresolved
disclosures, not cleared or verified findings. The per-file field
`retainsUnverifiedDisclosures` describes what this release record and exporter
preserve; it is not an assertion about the owner's knowledge or third-party rights.

This record is limited to version 1.7.3 and these exact bytes. New assets, altered
files, changed original findings, missing provenance records, missing disclosures,
and future releases do not inherit this direction. The historical 1.7.1 and 1.7.2
records remain unchanged and retain their independent version and hash bindings.

Private repository history, credentials, signing material and operational
configuration are not included. Existing licenses, notices and attribution remain
in place. Corresponding-source completeness, secret scanning, immutable public
source verification and exact private-build input checks remain mandatory.
Publication direction does not override applicable third-party restrictions.

## Exact unresolved audit scope

The single JSON block is hash-bound as part of this document.

```json
{
  "decisionId": "gaoge-1.7.3-2026-11-29",
  "version": "1.7.3",
  "items": [
    {
      "path": "resources/codex-locales/zh-CN.pak",
      "sha256": "2fcc82972ec5b9b3d1c7adbe7f5ccebbcec8f592383fd835c134a03e82bf8a24",
      "status": "unverified-language-pack",
      "reason": "Bundled binary existed at initial source import; no matching upstream source, generation recipe or redistributable license notice was located. New native locale path no longer needs the old installation workflow, but Tauri still bundles this payload.",
      "evidence": []
    },
    {
      "path": "scripts/codex-plugin-patch.cjs",
      "sha256": "a4b4bda741c18b825bd2dd9264f9ff60c96cc6b2eeaae7b49edc4a66901b0f16",
      "status": "unverified-embedded-proprietary-native-query",
      "reason": "Contains exact or apparently exact native Codex implementation extracted from installed application bundles. Permission for public source redistribution is not established; dynamic local inspection is a separate issue.",
      "evidence": []
    },
    {
      "path": "scripts/fixtures/codex-aggregate-selection-26.1103.js",
      "sha256": "9480c8024d6d085ab5b8ddfad0dcfcb15d17bbb9799b506a6347ce64e2c207bd",
      "status": "unverified-proprietary-native-code",
      "reason": "Contains exact or apparently exact native Codex implementation extracted from installed application bundles. Permission for public source redistribution is not established; dynamic local inspection is a separate issue.",
      "evidence": []
    },
    {
      "path": "scripts/fixtures/codex-model-filter-26.1007.js",
      "sha256": "ab7a77f5391828dc7b501aa6b6213fff91e5a6773ce6139521e2c48f473aa1f7",
      "status": "unverified-proprietary-native-code",
      "reason": "Contains exact or apparently exact native Codex implementation extracted from installed application bundles. Permission for public source redistribution is not established; dynamic local inspection is a separate issue.",
      "evidence": []
    },
    {
      "path": "scripts/fixtures/codex-model-filter-26.901.js",
      "sha256": "a887e17facf6671dea23df0ae90f3e243f7d01ef9340149aa2ef0c98bd98eba7",
      "status": "unverified-proprietary-native-code",
      "reason": "Contains exact or apparently exact native Codex implementation extracted from installed application bundles. Permission for public source redistribution is not established; dynamic local inspection is a separate issue.",
      "evidence": []
    },
    {
      "path": "scripts/fixtures/codex-service-tier-gate-26.915.js",
      "sha256": "c494c3fd30d9cc8dd8098e0b072791f4f437582cb92083b6797016d5a090695a",
      "status": "unverified-proprietary-native-code",
      "reason": "Contains exact or apparently exact native Codex implementation extracted from installed application bundles. Permission for public source redistribution is not established; dynamic local inspection is a separate issue.",
      "evidence": []
    },
    {
      "path": "scripts/fixtures/codex-ultra-query-26.1007.9446.js",
      "sha256": "cb1c0ff2b44c446c681ceaf55342e3ec3102d75686707e671ace7af0562658f6",
      "status": "unverified-proprietary-native-code",
      "reason": "Contains exact or apparently exact native Codex implementation extracted from installed application bundles. Permission for public source redistribution is not established; dynamic local inspection is a separate issue.",
      "evidence": []
    },
    {
      "path": "scripts/fixtures/codex-ultra-query-26.1007.js",
      "sha256": "73ee53ec97679a497f97ea2c182dc33d5940f68e8fe37aaf46665f893dec5a98",
      "status": "unverified-proprietary-native-code",
      "reason": "Contains exact or apparently exact native Codex implementation extracted from installed application bundles. Permission for public source redistribution is not established; dynamic local inspection is a separate issue.",
      "evidence": []
    },
    {
      "path": "scripts/fixtures/codex-ultra-query-26.1013.js",
      "sha256": "161ec008e27f93526137d6fb9dc6256df71bf39737fb9ca825c9d9cedec1d213",
      "status": "unverified-proprietary-native-code",
      "reason": "Contains exact or apparently exact native Codex implementation extracted from installed application bundles. Permission for public source redistribution is not established; dynamic local inspection is a separate issue.",
      "evidence": []
    },
    {
      "path": "scripts/fixtures/codex-ultra-query-26.1016.js",
      "sha256": "6af0be9ba3ccd52096f6854ad2a3dc4e5a56e377970a4c87b2581e64de28ea93",
      "status": "unverified-proprietary-native-code",
      "reason": "Contains exact or apparently exact native Codex implementation extracted from installed application bundles. Permission for public source redistribution is not established; dynamic local inspection is a separate issue.",
      "evidence": []
    },
    {
      "path": "scripts/fixtures/codex-ultra-query-26.1029.js",
      "sha256": "2cfe05071d006d665d139450f4e3994ee12157f7db81284aadd382b9417888f5",
      "status": "unverified-proprietary-native-code",
      "reason": "Contains exact or apparently exact native Codex implementation extracted from installed application bundles. Permission for public source redistribution is not established; dynamic local inspection is a separate issue.",
      "evidence": []
    },
    {
      "path": "scripts/fixtures/codex-ultra-query-26.1103.js",
      "sha256": "e0e306cbd1e676ebd6b6454b444d32216e06a08215081103e47b943f3f374846",
      "status": "unverified-proprietary-native-code",
      "reason": "Contains exact or apparently exact native Codex implementation extracted from installed application bundles. Permission for public source redistribution is not established; dynamic local inspection is a separate issue.",
      "evidence": []
    },
    {
      "path": "src/assets/customer-logos/beike.png",
      "sha256": "0d20d014262c003c10a6fb91eb0fe3c38a649584743c2bc2e8c41f4589b26bb7",
      "status": "unverified-customer-logo-permission",
      "reason": "Source URLs and an owner-supplied customer list are recorded, but neither establishes permission or endorsement for public redistribution.",
      "evidence": [
        "docs/login-company-logo-sources.md",
        "docs/login-university-logo-sources.md",
        "docs/login-university-logo-sources-extra.md"
      ]
    },
    {
      "path": "src/assets/customer-logos/cau.png",
      "sha256": "aacf769c2ef80a8b1eda410735c3cc68352bbe731a14944ce74b19fcf4bb3a31",
      "status": "unverified-customer-logo-permission",
      "reason": "Source URLs and an owner-supplied customer list are recorded, but neither establishes permission or endorsement for public redistribution.",
      "evidence": [
        "docs/login-company-logo-sources.md",
        "docs/login-university-logo-sources.md",
        "docs/login-university-logo-sources-extra.md"
      ]
    },
    {
      "path": "src/assets/customer-logos/csu.png",
      "sha256": "4265b758833d6867cef987e00919c21531456aee2d610a2a8529a574439cf829",
      "status": "unverified-customer-logo-permission",
      "reason": "Source URLs and an owner-supplied customer list are recorded, but neither establishes permission or endorsement for public redistribution.",
      "evidence": [
        "docs/login-company-logo-sources.md",
        "docs/login-university-logo-sources.md",
        "docs/login-university-logo-sources-extra.md"
      ]
    },
    {
      "path": "src/assets/customer-logos/hust.png",
      "sha256": "a815772c1b069aa7e920fbfdc12a094fe3415d48b5be48b7eff15591b6fd9a18",
      "status": "unverified-customer-logo-permission",
      "reason": "Source URLs and an owner-supplied customer list are recorded, but neither establishes permission or endorsement for public redistribution.",
      "evidence": [
        "docs/login-company-logo-sources.md",
        "docs/login-university-logo-sources.md",
        "docs/login-university-logo-sources-extra.md"
      ]
    },
    {
      "path": "src/assets/customer-logos/i-at.png",
      "sha256": "033c1f4731f1bde1b57e4dbc3aa88f2267f5d2aebd61026986f74d0c77c52f52",
      "status": "unverified-customer-logo-permission",
      "reason": "Source URLs and an owner-supplied customer list are recorded, but neither establishes permission or endorsement for public redistribution.",
      "evidence": [
        "docs/login-company-logo-sources.md",
        "docs/login-university-logo-sources.md",
        "docs/login-university-logo-sources-extra.md"
      ]
    },
    {
      "path": "src/assets/customer-logos/jd-donghong.png",
      "sha256": "33049c6e11eed96725ccdf9da61ccc4d6d69adfd4e86ac3ad5dc6b7117b4705c",
      "status": "unverified-customer-logo-permission",
      "reason": "Source URLs and an owner-supplied customer list are recorded, but neither establishes permission or endorsement for public redistribution.",
      "evidence": [
        "docs/login-company-logo-sources.md",
        "docs/login-university-logo-sources.md",
        "docs/login-university-logo-sources-extra.md"
      ]
    },
    {
      "path": "src/assets/customer-logos/kuaishou-dajia.png",
      "sha256": "47f3cc372635e3f378c287dc8eebd2d1fa84ff12d475707b5078b6221cfe9412",
      "status": "unverified-customer-logo-permission",
      "reason": "Source URLs and an owner-supplied customer list are recorded, but neither establishes permission or endorsement for public redistribution.",
      "evidence": [
        "docs/login-company-logo-sources.md",
        "docs/login-university-logo-sources.md",
        "docs/login-university-logo-sources-extra.md"
      ]
    },
    {
      "path": "src/assets/customer-logos/lzu.png",
      "sha256": "d5fba42abc96272b3b0328f202c1b5fff57e2b770f9fe9c8bc9571eff792d47f",
      "status": "unverified-customer-logo-permission",
      "reason": "Source URLs and an owner-supplied customer list are recorded, but neither establishes permission or endorsement for public redistribution.",
      "evidence": [
        "docs/login-company-logo-sources.md",
        "docs/login-university-logo-sources.md",
        "docs/login-university-logo-sources-extra.md"
      ]
    },
    {
      "path": "src/assets/customer-logos/mahua.png",
      "sha256": "16e4f67a6163de598ff0beac6c13947ec275a96c6df31684e287043d369ffc51",
      "status": "unverified-customer-logo-permission",
      "reason": "Source URLs and an owner-supplied customer list are recorded, but neither establishes permission or endorsement for public redistribution.",
      "evidence": [
        "docs/login-company-logo-sources.md",
        "docs/login-university-logo-sources.md",
        "docs/login-university-logo-sources-extra.md"
      ]
    },
    {
      "path": "src/assets/customer-logos/miniworld.png",
      "sha256": "b0ee6ce07dac2e73168bca4f492756f37425ca8f9e68a4c3671bf9c4be0c8ccc",
      "status": "unverified-customer-logo-permission",
      "reason": "Source URLs and an owner-supplied customer list are recorded, but neither establishes permission or endorsement for public redistribution.",
      "evidence": [
        "docs/login-company-logo-sources.md",
        "docs/login-university-logo-sources.md",
        "docs/login-university-logo-sources-extra.md"
      ]
    },
    {
      "path": "src/assets/customer-logos/modern-express.png",
      "sha256": "11e2fe9eed784d7791d1993979b2a9dc700b72896430af62617f19c2b4f45ba0",
      "status": "unverified-customer-logo-permission",
      "reason": "Source URLs and an owner-supplied customer list are recorded, but neither establishes permission or endorsement for public redistribution.",
      "evidence": [
        "docs/login-company-logo-sources.md",
        "docs/login-university-logo-sources.md",
        "docs/login-university-logo-sources-extra.md"
      ]
    },
    {
      "path": "src/assets/customer-logos/nudt.png",
      "sha256": "0aa6cad1237ebb64cf8dc10577e145cde765d96ef478ca08527a92f53b721659",
      "status": "unverified-customer-logo-permission",
      "reason": "Source URLs and an owner-supplied customer list are recorded, but neither establishes permission or endorsement for public redistribution.",
      "evidence": [
        "docs/login-company-logo-sources.md",
        "docs/login-university-logo-sources.md",
        "docs/login-university-logo-sources-extra.md"
      ]
    },
    {
      "path": "src/assets/customer-logos/supermap.png",
      "sha256": "f936bd56b4b830eb100c6d567a6bd04414a73f06e12208950e38bc2fe14fd708",
      "status": "unverified-customer-logo-permission",
      "reason": "Source URLs and an owner-supplied customer list are recorded, but neither establishes permission or endorsement for public redistribution.",
      "evidence": [
        "docs/login-company-logo-sources.md",
        "docs/login-university-logo-sources.md",
        "docs/login-university-logo-sources-extra.md"
      ]
    },
    {
      "path": "src/assets/customer-logos/sysu.png",
      "sha256": "f2d89651cff36b3f85a3be31fbba5f323af9cbc34226e50260d7c854d83eabf1",
      "status": "unverified-customer-logo-permission",
      "reason": "Source URLs and an owner-supplied customer list are recorded, but neither establishes permission or endorsement for public redistribution.",
      "evidence": [
        "docs/login-company-logo-sources.md",
        "docs/login-university-logo-sources.md",
        "docs/login-university-logo-sources-extra.md"
      ]
    },
    {
      "path": "src/assets/customer-logos/szu.png",
      "sha256": "7ce8a0fa422d867c6307fa019d96c60231c9909b1928852e35953c1c21098f78",
      "status": "unverified-customer-logo-permission",
      "reason": "Source URLs and an owner-supplied customer list are recorded, but neither establishes permission or endorsement for public redistribution.",
      "evidence": [
        "docs/login-company-logo-sources.md",
        "docs/login-university-logo-sources.md",
        "docs/login-university-logo-sources-extra.md"
      ]
    },
    {
      "path": "src/assets/customer-logos/tongji.png",
      "sha256": "9b1dc6ad970bca74e5e60c65896ab2a947db1902652205406180d00e706cc144",
      "status": "unverified-customer-logo-permission",
      "reason": "Source URLs and an owner-supplied customer list are recorded, but neither establishes permission or endorsement for public redistribution.",
      "evidence": [
        "docs/login-company-logo-sources.md",
        "docs/login-university-logo-sources.md",
        "docs/login-university-logo-sources-extra.md"
      ]
    },
    {
      "path": "src/assets/customer-logos/tsinghua.png",
      "sha256": "22f8bae24a292359ad7b7bc0388cad32bfd85a96986c8261944d98ccdcd903c0",
      "status": "unverified-customer-logo-permission",
      "reason": "Source URLs and an owner-supplied customer list are recorded, but neither establishes permission or endorsement for public redistribution.",
      "evidence": [
        "docs/login-company-logo-sources.md",
        "docs/login-university-logo-sources.md",
        "docs/login-university-logo-sources-extra.md"
      ]
    },
    {
      "path": "src/assets/customer-logos/westlake.png",
      "sha256": "075b4ec30bd6018af73742552945cfb7c8c513a68dfe5cf21f986d7cdf8bee96",
      "status": "unverified-customer-logo-permission",
      "reason": "Source URLs and an owner-supplied customer list are recorded, but neither establishes permission or endorsement for public redistribution.",
      "evidence": [
        "docs/login-company-logo-sources.md",
        "docs/login-university-logo-sources.md",
        "docs/login-university-logo-sources-extra.md"
      ]
    },
    {
      "path": "src/assets/customer-logos/zjnu.png",
      "sha256": "ef6ce3cbdc4065fdebb813779e602aaa10254f484b858e2abdd9938b29500397",
      "status": "unverified-customer-logo-permission",
      "reason": "Source URLs and an owner-supplied customer list are recorded, but neither establishes permission or endorsement for public redistribution.",
      "evidence": [
        "docs/login-company-logo-sources.md",
        "docs/login-university-logo-sources.md",
        "docs/login-university-logo-sources-extra.md"
      ]
    },
    {
      "path": "src/assets/customer-logos/zuel.png",
      "sha256": "f1485aab2b23a7b0a8181c1b2c46169bdbe284b934c840a896f73faf62b96ce9",
      "status": "unverified-customer-logo-permission",
      "reason": "Source URLs and an owner-supplied customer list are recorded, but neither establishes permission or endorsement for public redistribution.",
      "evidence": [
        "docs/login-company-logo-sources.md",
        "docs/login-university-logo-sources.md",
        "docs/login-university-logo-sources-extra.md"
      ]
    },
    {
      "path": "src/assets/provider-logos/claude.svg",
      "sha256": "a67e829a1f62a1e1024fc75718aa49056f540c29e0a88a9949ccca8cd4745b16",
      "status": "provider-logo-review-pending",
      "reason": "Provider-identification SVG is used in the UI; retained use is not automatically an AGPL grant. Check the source asset license and trademark-use conditions before public distribution.",
      "evidence": []
    },
    {
      "path": "src/assets/provider-logos/deepseek.svg",
      "sha256": "340240628ba95b147e252be0386fd801f8f3a35f14c411633767f4aa9c45c1d4",
      "status": "provider-logo-review-pending",
      "reason": "Provider-identification SVG is used in the UI; retained use is not automatically an AGPL grant. Check the source asset license and trademark-use conditions before public distribution.",
      "evidence": []
    },
    {
      "path": "src/assets/provider-logos/glm.svg",
      "sha256": "b145d40f8373637ed4c32c425265b721a4b8b27067480a1596d60a09ea30302b",
      "status": "provider-logo-review-pending",
      "reason": "Provider-identification SVG is used in the UI; retained use is not automatically an AGPL grant. Check the source asset license and trademark-use conditions before public distribution.",
      "evidence": []
    },
    {
      "path": "src/assets/provider-logos/grok.svg",
      "sha256": "fb9179372a0d7a2b03c2bd701343dcf6c82d90189f43accc5f8d69805e6f5993",
      "status": "provider-logo-review-pending",
      "reason": "Provider-identification SVG is used in the UI; retained use is not automatically an AGPL grant. Check the source asset license and trademark-use conditions before public distribution.",
      "evidence": []
    },
    {
      "path": "src/assets/provider-logos/kimi.svg",
      "sha256": "89264832e891d42ed8aa05f8a8c60908af2f909e158105692aeb463ccbd65073",
      "status": "provider-logo-review-pending",
      "reason": "Provider-identification SVG is used in the UI; retained use is not automatically an AGPL grant. Check the source asset license and trademark-use conditions before public distribution.",
      "evidence": []
    },
    {
      "path": "src/assets/provider-logos/openai.svg",
      "sha256": "54f14ccd805a266f6e97fa23361235b4e928043fd1c399060564027ab50ba132",
      "status": "provider-logo-review-pending",
      "reason": "Provider-identification SVG is used in the UI; retained use is not automatically an AGPL grant. Check the source asset license and trademark-use conditions before public distribution.",
      "evidence": []
    },
    {
      "path": "theme-resources/sources/dalao-dianyan.webp",
      "sha256": "489390d9ad49c303438187735e827620778b4e84cb036a8d884d1792ab3ec33e",
      "status": "unverified-third-party-artwork",
      "reason": "Retained upstream software MIT notice explicitly does not clear picture/character rights; provenance reports missing or unverified rights evidence.",
      "evidence": [
        "theme-resources/licenses/heige-NOTICE.md",
        "theme-resources/licenses/heige-ASSET_PROVENANCE.md"
      ]
    },
    {
      "path": "theme-resources/sources/deepspace-dawn.webp",
      "sha256": "8d0b6d47bcbc6d39ecc91a897742b211fa58be8b0b9f8334c612dbeb8026089e",
      "status": "unverified-third-party-artwork",
      "reason": "Retained upstream software MIT notice explicitly does not clear picture/character rights; provenance reports missing or unverified rights evidence.",
      "evidence": [
        "theme-resources/licenses/heige-NOTICE.md",
        "theme-resources/licenses/heige-ASSET_PROVENANCE.md"
      ]
    },
    {
      "path": "theme-resources/sources/deepspace-star.webp",
      "sha256": "f54f01c3190e0a40984de0d16913681870f2f457fd3f8a0a4c998a89a2928fc0",
      "status": "unverified-third-party-artwork",
      "reason": "Retained upstream software MIT notice explicitly does not clear picture/character rights; provenance reports missing or unverified rights evidence.",
      "evidence": [
        "theme-resources/licenses/heige-NOTICE.md",
        "theme-resources/licenses/heige-ASSET_PROVENANCE.md"
      ]
    },
    {
      "path": "theme-resources/sources/dragonball-super-saiyan.webp",
      "sha256": "9b05d1b74abc7936ed2d4f5b80f1aa9f284dd0e5dd7817c2ce7d7a1e52ea473e",
      "status": "unverified-third-party-artwork",
      "reason": "Retained upstream software MIT notice explicitly does not clear picture/character rights; provenance reports missing or unverified rights evidence.",
      "evidence": [
        "theme-resources/licenses/heige-NOTICE.md",
        "theme-resources/licenses/heige-ASSET_PROVENANCE.md"
      ]
    },
    {
      "path": "theme-resources/sources/gaoge-preview-sheet.jpg",
      "sha256": "2835bb2ccf5344c07b5088dae33eb7ca90a5392a53d51450c5a822826d94a3ae",
      "status": "declared-original-art-review-pending",
      "reason": "Theme catalog declares Gaoge original artwork. Preserve this declaration, but record the original author/source and owner authorization before marking the exact asset cleared.",
      "evidence": [
        "theme-resources/themes.json"
      ]
    },
    {
      "path": "theme-resources/sources/genshin-dawn.webp",
      "sha256": "75f0ceb98028492d88bdeca77da955a1b9d06d09b2dddb0cc3a5301c91621773",
      "status": "unverified-third-party-artwork",
      "reason": "Retained upstream software MIT notice explicitly does not clear picture/character rights; provenance reports missing or unverified rights evidence.",
      "evidence": [
        "theme-resources/licenses/heige-NOTICE.md",
        "theme-resources/licenses/heige-ASSET_PROVENANCE.md"
      ]
    },
    {
      "path": "theme-resources/sources/qq-2007-deep.svg",
      "sha256": "08a94088f743c5567068af8d6419349e9e5200dc95769562d444e818e7bec9ab",
      "status": "qq-artwork-rights-review-required",
      "reason": "QQ-related preview/artwork is separate from the MIT structural CSS. Existing notice requires an independent image/character/trademark rights review, not blanket relicensing.",
      "evidence": [
        "theme-resources/licenses/codex-qq-2007-NOTICE.md",
        "theme-resources/licenses/codex-qq-2007-ASSET-PROVENANCE.md"
      ]
    },
    {
      "path": "theme-resources/sources/qq-retro.png",
      "sha256": "31bde93bb02d6723e0b6aa0ead675577604120acb0a6799163dd37f5cdd0a08e",
      "status": "qq-artwork-rights-review-required",
      "reason": "QQ-related preview/artwork is separate from the MIT structural CSS. Existing notice requires an independent image/character/trademark rights review, not blanket relicensing.",
      "evidence": [
        "theme-resources/licenses/codex-qq-2007-NOTICE.md",
        "theme-resources/licenses/codex-qq-2007-ASSET-PROVENANCE.md"
      ]
    },
    {
      "path": "theme-resources/sources/wuthering-echo.webp",
      "sha256": "d85fabf57ce3ceed3e3f8279898136469b65495c4379f9f471402d3c9541beed",
      "status": "unverified-third-party-artwork",
      "reason": "Retained upstream software MIT notice explicitly does not clear picture/character rights; provenance reports missing or unverified rights evidence.",
      "evidence": [
        "theme-resources/licenses/heige-NOTICE.md",
        "theme-resources/licenses/heige-ASSET_PROVENANCE.md"
      ]
    },
    {
      "path": "theme-resources/vendor/codex-qq-2007-assets/assistant.png",
      "sha256": "080718881233301fb93e3b52cbcda7a62ab21159beacd4ac46fc59a048443f13",
      "status": "qq-artwork-rights-review-required",
      "reason": "QQ-related preview/artwork is separate from the MIT structural CSS. Existing notice requires an independent image/character/trademark rights review, not blanket relicensing.",
      "evidence": [
        "theme-resources/licenses/codex-qq-2007-NOTICE.md",
        "theme-resources/licenses/codex-qq-2007-ASSET-PROVENANCE.md"
      ]
    },
    {
      "path": "theme-resources/vendor/codex-qq-2007-assets/qq-show.png",
      "sha256": "c6a7530cf8410c85c664ea94a7809a1bab885da47d74429afc70ece235da9681",
      "status": "qq-artwork-rights-review-required",
      "reason": "QQ-related preview/artwork is separate from the MIT structural CSS. Existing notice requires an independent image/character/trademark rights review, not blanket relicensing.",
      "evidence": [
        "theme-resources/licenses/codex-qq-2007-NOTICE.md",
        "theme-resources/licenses/codex-qq-2007-ASSET-PROVENANCE.md"
      ]
    },
    {
      "path": "theme-resources/vendor/codex-qq-2007-assets/qq2007-icons.png",
      "sha256": "1ec9533230a8ac61a2a4b0dd13d869b590a1c2b590e33bd3821f7daf21c9c19b",
      "status": "qq-artwork-rights-review-required",
      "reason": "QQ-related preview/artwork is separate from the MIT structural CSS. Existing notice requires an independent image/character/trademark rights review, not blanket relicensing.",
      "evidence": [
        "theme-resources/licenses/codex-qq-2007-NOTICE.md",
        "theme-resources/licenses/codex-qq-2007-ASSET-PROVENANCE.md"
      ]
    },
    {
      "path": "src/assets/provider-logos/gemini.svg",
      "sha256": "cbdf6be0a1733a5bb89da9a4d877f90835d191f700cbfbbf4cd438be1ddd5a6e",
      "status": "provider-logo-review-pending",
      "reason": "Google Gemini provider-identification SVG is used in the UI. No source-asset license or third-party redistribution permission evidence was provided or located for this release review; retention is not an AGPL grant or a claim of trademark authorization.",
      "evidence": []
    }
  ]
}
```
