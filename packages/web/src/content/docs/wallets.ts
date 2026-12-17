import type { Doc } from "@/lib/docs-types";

// One reference page for every wallet and contract address (jay, 2026-12-02: "add all the information about
// wallet address and private key and contract addresses into the Verex docs").
//
// Rule for this page: print a private key ONLY when it is already public — anvil's development accounts, derived
// from the famous `test … junk` mnemonic. Every key that guards something real (the staging and production operator
// keys, the staging and production demo mnemonics, a developer's own VEREX_OPERATOR_KEY) is named by WHERE it lives,
// never printed. This page is served by staging and production too.
//
// Sources, checked 2026-12-02:
//   - anvil keys: `cast wallet private-key --mnemonic "test … junk" --mnemonic-index 0..9`
//     (the same ANVIL_MNEMONIC as packages/sdk/src/chain.ts);
//   - key sources per environment: packages/api/src/chain.ts (demoMnemonic) and docs/runbooks/deploy.md §3–4;
//   - production operator + contracts: production's `/backend/config`; its demo wallets #1–5: `/backend/wallet/1..5`
//     (not anvil's addresses, so production uses a private mnemonic);
//   - staging operator: `isOperator(address)` on the staging CTFExchange on Sepolia returned true for 0xABDB…6d8B;
//     the same call on the older Sepolia production exchange returned true for production's 0x6346…04b5;
//   - Sepolia and devnet contracts: packages/contracts/deployments.json;
//   - local contracts: the local API's `/config` plus the UMA adapter's `oo()`. These change on every reset.
const ANVIL: [string, string, string][] = [
  ["0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266", "0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80", "op"],
  ["0x70997970C51812dc3A010C7d01b50e0d17dc79C8", "0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d", "pick"],
  ["0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC", "0x5de4111afa1a4b94908f83103eb1f1706367c2e68ca870fc3fb9a804cdab365a", "pick"],
  ["0x90F79bf6EB2c4f870365E785982E1f101E93b906", "0x7c852118294e51e653712a81e05800f419141751be58f605c371e15141b007a6", "pick"],
  ["0x15d34AAf54267DB7D7c367839AAf71A00a2C6A65", "0x47e179ec197488593b187f80a00eb0da91f1b9d0b13f8733639f19c30a34926a", "pick"],
  ["0x9965507D1a55bcC2695C58ba16FB37d819B0A4dc", "0x8b3a350cf5c34c9194ca85829a2df0ec3153be0318b5e2d3348e872092edffba", "pick"],
  ["0x976EA74026E726554dB657fA54763abd0C3a0aa9", "0x92db14e403b83dfe3df233f83dfa3a0d7096f21ca9b0d6d6b8d88b2b4ec1564e", "api"],
  ["0x14dC79964da2C08b23698B3D3cc7Ca32193d9955", "0x4bbbf85ce3377467afe5d46f804f221813b2bb87f24d81f60f1fcdbf7cbf4356", "api"],
  ["0x23618e81E3f5cdF7f54C3d65f7FBc0aBf5B21E8f", "0xdbda1821b80551c9d65939329250298aa3472ba22feea921c0cf5d620ea67b97", "api"],
  ["0xa0Ee7A142d267C1f36714E4a8F75612F20a79720", "0x2a871d0798f97d79848a013d4936a73bf4cc922c825d33c1cf7073dff6d409c6", "api"],
];

const PROD_WALLETS = [
  "0x7E0ac9757DB985447144A78DB08Ee57da99266b5",
  "0x4C8Cdbea54EAfc8c9d092c8E92Df0536C03Ba63b",
  "0x489E4a1f839dd44a8dDA97992C71d74d5EA718f2",
  "0xD671656D25743c8F59BBFD520fd4732273a78F77",
  "0x249C594F240c2e1C93fd56Dc24084411b7D73376",
];

const OP_PROD = "0x6346dCD73421e7D6CA9A47e3e8abA07c6f0704b5";
const OP_STAGING = "0xABDB93C5642f3342D5195fcf8c1A735e32266d8B";

const c = (s: string) => `\`${s}\``;

const anvilRows = (label: (i: number, kind: string) => string) =>
  ANVIL.map(([addr, key, kind], i) => [label(i, kind), c(addr), c(key)]);

const CONTRACTS = {
  prod: [
    ["JUSD", "0x55F1b740d15c097eD1FfD0520540131A5B7127e6"],
    ["ConditionalTokens", "0x8676ea7FcCf586fBaB48B36e635264C473651B40"],
    ["CTFExchange", "0xF9abc16a92BFfA62a83c697264Bb4C05167991b5"],
  ],
  staging: [
    ["JUSD", "0xF0AB63E3E34c86978F049c1eFc04C144E9c13edD"],
    ["ConditionalTokens", "0xCa4d32755Fa9a6A04bECF42D6FE501AFF0dcaCBB"],
    ["CTFExchange", "0x19f303463CFC1181D9111B1AEf6EE3115a89DD22"],
    ["UmaCtfAdapter", "0x1B45F820FBcc38e477F30d78e207622F24ab00AC"],
    ["MockOptimisticOracleV2", "0x9f1263B8f0355673619168b5B8c0248f1d03e88C"],
  ],
  sepoliaProd: [
    ["JUSD", "0xAc0328f49c4ED8ea1B1C1AaBb86441dD9682b6B6"],
    ["ConditionalTokens", "0xEB100D76E2F3E3B5176593b5aAfbEB5a1d90Fb04"],
    ["CTFExchange", "0xcB2271f5Eb6337a1938ab8a9190e12A9773599Cf"],
  ],
  local: [
    ["JUSD", "0x9aAE996165b442F77405381fD520F5f5875a79eC"],
    ["ConditionalTokens", "0xf959D7C9287432B73aC5AfA0e367a2D3895eF0Bc"],
    ["CTFExchange", "0x5CDb61BbEB1251637811776Dc336df5ae6893cE6"],
    ["UmaCtfAdapter", "0x0f12FbC0DcF1963B661D9fae19269Abda90B3308"],
    ["MockOptimisticOracleV2", "0x58f7AAecd0375DAB40118619592d490011DcC70C"],
  ],
};

const contractTable = (rows: string[][], head: string[]) => ({
  table: { head, rows: rows.map(([name, addr]) => [`**${name}**`, c(addr!)]) },
});

export const wallets: Doc = {
  slug: "wallets",
  group: "technical",
  icon: "coins",
  content: {
    en: {
      title: "Wallets, keys & contracts",
      summary: "Every wallet and contract address in each environment, and which private keys are public.",
      lead: "A single reference for the accounts and contracts Verex uses. A private key is printed here only when it is already public: anvil's development accounts. Every key that guards something real is named by where it lives, never shown.",
      sections: [
        {
          id: "sources",
          heading: "Where each environment's keys come from",
          blocks: [
            {
              table: {
                head: ["Environment", "Demo wallets #1–9", "Operator (#0)"],
                rows: [
                  [
                    "**Local**",
                    "Anvil's public mnemonic `test test test test test test test test test test test junk`. Keys below.",
                    "`VEREX_OPERATOR_KEY` in the repo-root `.env`. When it is unset, anvil #0.",
                  ],
                  [
                    "**Production** (Jayverse devnet)",
                    "A private mnemonic in Secret Manager (`verex-demo-mnemonic-<DB_NAME>`).",
                    "Its own key in Secret Manager.",
                  ],
                  [
                    "**Staging** (Sepolia)",
                    "A private mnemonic in Secret Manager (`verex-demo-mnemonic-<DB_NAME>`).",
                    "Its own key in Secret Manager.",
                  ],
                ],
              },
            },
            {
              p: "The wallet picker shows demo wallets #1–5. Wallets #6–9 exist only in the API: they can place orders and vote on the UMA jury, but the picker does not list them. On a local chain it also lists ten UMA voters, wallets #11–20 of anvil's mnemonic; their addresses and keys are in How to use Verex, section 1.",
            },
          ],
        },
        {
          id: "anvil",
          heading: "Local accounts (anvil, public keys)",
          blocks: [
            {
              p: "Anvil's ten default accounts, each prefunded with 10,000 ETH on a fresh chain. Import one into MetaMask, or pass the key to `cast --private-key`:",
            },
            {
              table: {
                head: ["Account", "Address", "Private key"],
                rows: anvilRows((i, kind) =>
                  kind === "op" ? "**#0** · operator when `.env` sets none" : kind === "pick" ? `**#${i}** · Demo Wallet ${i}` : `**#${i}** · API only`,
                ),
              },
            },
            {
              note: "Anyone can derive these keys. The local chain is a Sepolia fork that keeps chain id `11155111`, so a transaction signed with one of them is also valid on real Sepolia. Never fund these addresses on a real network.",
            },
          ],
        },
        {
          id: "operators",
          heading: "Operator addresses",
          blocks: [
            {
              p: "The operator deploys the backbone, makes markets, mints jUSD for the faucet and card deposits, and resolves operator markets. Its address is public; its key is not.",
            },
            {
              table: {
                head: ["Environment", "Address", "Key lives in"],
                rows: [
                  ["**Production**", c(OP_PROD), "Secret Manager"],
                  ["**Staging**", c(OP_STAGING), "Secret Manager"],
                  ["**Local**", "Whatever `VEREX_OPERATOR_KEY` holds; anvil #0 when it is unset", "Repo-root `.env`"],
                ],
              },
            },
            {
              note: "Production's operator also operates the older production exchange on Sepolia. Both rows were checked on-chain with the exchange's `isOperator` on 2026-12-02.",
            },
          ],
        },
        {
          id: "prod-wallets",
          heading: "Production demo wallets",
          blocks: [
            {
              table: {
                head: ["Wallet", "Address"],
                rows: PROD_WALLETS.map((a, i) => [`**Demo Wallet ${i + 1}**`, c(a)]),
              },
            },
            {
              p: "Their keys come from production's private mnemonic and are not shown. Staging's demo wallets come from a different private mnemonic.",
            },
          ],
        },
        {
          id: "contracts",
          heading: "Contract addresses",
          blocks: [
            { p: "**Production** — Jayverse devnet, chain id `313370`:" },
            contractTable(CONTRACTS.prod, ["Contract", "Address"]),
            {
              note: "As of 2026-12-02 these three addresses hold no code: the devnet was re-forked after they were deployed. See Networks: local, devnet & Sepolia.",
            },
            { p: "**Staging** — Sepolia, chain id `11155111`:" },
            contractTable(CONTRACTS.staging, ["Contract", "Address"]),
            { p: "**Earlier production backbone** — Sepolia, used until 2026-09-15 and still deployed:" },
            contractTable(CONTRACTS.sepoliaProd, ["Contract", "Address"]),
            { p: "**Local** — a snapshot from 2026-12-02:" },
            contractTable(CONTRACTS.local, ["Contract", "Address"]),
            {
              note: "Local addresses change every time `scripts/reset.sh` redeploys the backbone. Read the current ones from the local API with `curl localhost:4000/config`; the oracle mock is `cast call <umaAdapter> \"oo()(address)\"`. The canonical record for Sepolia and the devnet is `packages/contracts/deployments.json`.",
            },
          ],
        },
      ],
    },
    ko: {
      title: "지갑·키·컨트랙트 주소",
      summary: "환경별 지갑 주소와 컨트랙트 주소, 그리고 어떤 개인 키가 공개되어 있는지 한곳에 모았습니다.",
      lead: "Verex가 쓰는 계정과 컨트랙트를 한 페이지에서 찾아볼 수 있습니다. 개인 키는 이미 공개된 anvil 개발용 계정의 것만 싣습니다. 실제로 무언가를 지키는 키는 어디에 보관되는지만 적고 키 자체는 보여 주지 않습니다.",
      sections: [
        {
          id: "sources",
          heading: "환경별 키는 어디서 오는가",
          blocks: [
            {
              table: {
                head: ["환경", "데모 지갑 #1–9", "운영자 (#0)"],
                rows: [
                  [
                    "**로컬**",
                    "anvil의 공개 니모닉 `test test test test test test test test test test test junk`에서 나옵니다. 키는 아래에 있습니다.",
                    "저장소 루트 `.env`의 `VEREX_OPERATOR_KEY`를 씁니다. 비어 있으면 anvil #0을 씁니다.",
                  ],
                  [
                    "**프로덕션** (Jayverse devnet)",
                    "Secret Manager에 있는 비공개 니모닉(`verex-demo-mnemonic-<DB_NAME>`)에서 나옵니다.",
                    "Secret Manager에 따로 보관된 키를 씁니다.",
                  ],
                  [
                    "**스테이징** (Sepolia)",
                    "Secret Manager에 있는 비공개 니모닉(`verex-demo-mnemonic-<DB_NAME>`)에서 나옵니다.",
                    "Secret Manager에 따로 보관된 키를 씁니다.",
                  ],
                ],
              },
            },
            {
              p: "지갑 선택기에는 데모 지갑 #1–5만 나옵니다. #6–9는 API에만 있는 지갑으로, 주문을 내거나 UMA 배심원으로 투표할 수 있지만 선택기에는 보이지 않습니다. 로컬 체인에서는 anvil 니모닉의 #11–20번인 UMA 투표자 열 개도 나오며, 주소와 키는 「Verex 사용법」 1번 항목에 있습니다.",
            },
          ],
        },
        {
          id: "anvil",
          heading: "로컬 계정 (anvil, 공개 키)",
          blocks: [
            {
              p: "anvil의 기본 계정 열 개입니다. 체인을 새로 띄우면 각각 10,000 ETH를 갖고 시작합니다. MetaMask로 가져오거나 `cast --private-key`에 넣어 쓰면 됩니다.",
            },
            {
              table: {
                head: ["계정", "주소", "개인 키"],
                rows: anvilRows((i, kind) =>
                  kind === "op" ? "**#0** · `.env`에 키가 없을 때의 운영자" : kind === "pick" ? `**#${i}** · 데모 지갑 ${i}` : `**#${i}** · API 전용`,
                ),
              },
            },
            {
              note: "이 키들은 누구나 도출할 수 있습니다. 로컬 체인은 체인 ID `11155111`을 그대로 쓰는 Sepolia 포크라서, 여기서 서명한 트랜잭션은 실제 Sepolia에서도 유효합니다. 실제 네트워크에서는 이 주소로 절대 자금을 보내지 마세요.",
            },
          ],
        },
        {
          id: "operators",
          heading: "운영자 주소",
          blocks: [
            {
              p: "운영자는 백본을 배포하고, 시장을 조성하고, Faucet과 카드 입금용 jUSD를 발행하고, 운영자 마켓을 정산합니다. 주소는 공개되어 있지만 키는 공개하지 않습니다.",
            },
            {
              table: {
                head: ["환경", "주소", "키 보관 위치"],
                rows: [
                  ["**프로덕션**", c(OP_PROD), "Secret Manager"],
                  ["**스테이징**", c(OP_STAGING), "Secret Manager"],
                  ["**로컬**", "`VEREX_OPERATOR_KEY`에 든 키의 주소. 비어 있으면 anvil #0", "저장소 루트 `.env`"],
                ],
              },
            },
            {
              note: "프로덕션 운영자는 Sepolia에 남아 있는 예전 프로덕션 거래소의 운영자이기도 합니다. 두 주소 모두 2026-12-02에 거래소의 `isOperator`로 온체인에서 확인했습니다.",
            },
          ],
        },
        {
          id: "prod-wallets",
          heading: "프로덕션 데모 지갑",
          blocks: [
            {
              table: {
                head: ["지갑", "주소"],
                rows: PROD_WALLETS.map((a, i) => [`**데모 지갑 ${i + 1}**`, c(a)]),
              },
            },
            {
              p: "이 지갑들의 키는 프로덕션의 비공개 니모닉에서 나오므로 싣지 않습니다. 스테이징의 데모 지갑은 또 다른 비공개 니모닉에서 나옵니다.",
            },
          ],
        },
        {
          id: "contracts",
          heading: "컨트랙트 주소",
          blocks: [
            { p: "**프로덕션** — Jayverse devnet, 체인 ID `313370`:" },
            contractTable(CONTRACTS.prod, ["컨트랙트", "주소"]),
            {
              note: "2026-12-02 기준으로 이 세 주소에는 코드가 없습니다. 배포한 뒤에 devnet을 다시 포크했기 때문입니다. 자세한 내용은 「네트워크: 로컬, devnet, Sepolia」 문서를 보세요.",
            },
            { p: "**스테이징** — Sepolia, 체인 ID `11155111`:" },
            contractTable(CONTRACTS.staging, ["컨트랙트", "주소"]),
            { p: "**예전 프로덕션 백본** — Sepolia. 2026-09-15까지 썼고 지금도 배포되어 있습니다:" },
            contractTable(CONTRACTS.sepoliaProd, ["컨트랙트", "주소"]),
            { p: "**로컬** — 2026-12-02 시점의 값:" },
            contractTable(CONTRACTS.local, ["컨트랙트", "주소"]),
            {
              note: "로컬 주소는 `scripts/reset.sh`가 백본을 다시 배포할 때마다 바뀝니다. 현재 값은 로컬 API에서 `curl localhost:4000/config`로 읽고, 오라클 목은 `cast call <umaAdapter> \"oo()(address)\"`로 확인하세요. Sepolia와 devnet 주소의 원본 기록은 `packages/contracts/deployments.json`입니다.",
            },
          ],
        },
      ],
    },
  },
};
