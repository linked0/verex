import type { Doc } from "@/lib/docs-types";

// The three networks Jayverse runs on, seen from Verex (jay, 2026-12-02: "add chains information from Jayverse to
// verex docs site"). The facts come from the Jayverse side's single model of them — rabbit `lib/chains.ts` and the
// address book in rabbit `lib/devnet.ts`, shown live at jaylabs.xyz/chains — plus this repo's
// `packages/contracts/deployments.json`, and read-only checks made on 2026-12-02:
//   - the devnet's `/status` reported chain 313370, a Sepolia fork from block 11,701,069, healthy;
//   - production's `/config` reported chain 313370 with the deployments.json devnet addresses;
//   - `eth_getCode` at those three addresses on the devnet returned `0x`;
//   - the Sepolia staging and prod backbones still had code.
// This is a static page: it says what each network is FOR and how to reach it. Anything that changes by the minute
// (head blocks, faucet budget, whether a contract has code today) belongs on jaylabs.xyz/chains, which reads it live.
// Update the dated note in "verex" when the devnet backbone is redeployed.
export const networks: Doc = {
  slug: "networks",
  group: "technical",
  icon: "wallet",
  content: {
    en: {
      title: "Networks: local, devnet & Sepolia",
      summary: "The three chains Jayverse runs on, which one each Verex environment uses, and how to add each to MetaMask.",
      lead: "Verex is one service in Jayverse, a small ecosystem of blockchain and AI services that share three networks. They are not interchangeable: each has its own job. This page says what each network is for, where each Verex environment points, and how to reach each one from a wallet.",
      sections: [
        {
          id: "three",
          heading: "Three networks, three jobs",
          blocks: [
            {
              table: {
                head: ["Network", "Chain id", "Job"],
                rows: [
                  [
                    "**Local Anvil**",
                    "`11155111`",
                    "The inner loop on a developer's machine. A fork of Sepolia that keeps Sepolia's chain id on purpose, so MetaMask's real delegation framework works on it. Reset it, snapshot it, break it freely. Blocks are mined only when a transaction arrives.",
                  ],
                  [
                    "**Jayverse devnet**",
                    "`313370`",
                    "Shared state that the cloud services target. Always on, about one block every 12 seconds, seeded with the Jayverse address book. Like the local chain, it is a fork of Sepolia, but with its own chain id.",
                  ],
                  [
                    "**Sepolia**",
                    "`11155111`",
                    "A real public testnet. Price feeds and the optimistic oracle answer only here; on the two forks they are frozen at the fork block. That is the main reason Sepolia is still in use.",
                  ],
                ],
              },
            },
            {
              note: "The local chain and Sepolia share chain id `11155111`. A transaction signed on the local fork is also valid on real Sepolia, so use throwaway keys locally, never a key that holds anything on Sepolia.",
            },
          ],
        },
        {
          id: "endpoints",
          heading: "Endpoints, explorers and faucets",
          blocks: [
            {
              table: {
                head: ["Network", "RPC", "Explorer · faucet"],
                rows: [
                  [
                    "**Local Anvil**",
                    "`http://127.0.0.1:8545` (WebSocket on the same port)",
                    "No explorer UI; Anvil answers Otterscan's `ots_*` methods. Faucet: Anvil's ten prefunded accounts, 10,000 ETH each.",
                  ],
                  [
                    "**Jayverse devnet**",
                    "`https://devnet.jaylabs.xyz/rpc` · WebSocket `wss://devnet.jaylabs.xyz/ws`",
                    "Otterscan at `https://explorer.devnet.jaylabs.xyz`. Faucet at `https://devnet.jaylabs.xyz/faucet`, with a budget per address and per day. Health at `https://devnet.jaylabs.xyz/status`.",
                  ],
                  [
                    "**Sepolia**",
                    "Any public Sepolia RPC",
                    "Etherscan at `https://sepolia.etherscan.io`. Public faucets (Google Cloud, Alchemy); Jayverse does not run one.",
                  ],
                ],
              },
            },
          ],
        },
        {
          id: "verex",
          heading: "Where each Verex environment runs",
          blocks: [
            {
              table: {
                head: ["Environment", "Network", "Contracts"],
                rows: [
                  [
                    "**Local** (a developer's machine)",
                    "Local Anvil",
                    "A full backbone deployed by this repo's scripts, mock oracle included. Addresses change when the chain is reset, so read them from the local API's `GET /config`.",
                  ],
                  [
                    "**Production** (`verex.jaylabs.xyz`)",
                    "Jayverse devnet, since 2026-09-15",
                    "jUSD `0x55F1b740d15c097eD1FfD0520540131A5B7127e6`, ConditionalTokens `0x8676ea7FcCf586fBaB48B36e635264C473651B40`, CTFExchange `0xF9abc16a92BFfA62a83c697264Bb4C05167991b5`. No UMA adapter on the devnet.",
                  ],
                  [
                    "**Staging**",
                    "Sepolia",
                    "Its own full backbone with the UMA adapter and mock oracle. See the addresses in Architecture: web, API & Sepolia.",
                  ],
                ],
              },
            },
            {
              note: "As of 2026-12-02 the devnet holds no contract code at production's three addresses: the devnet was re-forked after they were deployed. Production's on-chain settlement is paused until the backbone is redeployed there. The Sepolia backbone production used before 2026-09-15 is still deployed and still serves the oracle-dependent resolution tests.",
            },
          ],
        },
        {
          id: "metamask",
          heading: "Adding them to MetaMask",
          blocks: [
            {
              ul: [
                "**Sepolia** is built in. Turn on *Show test networks* in MetaMask's network list.",
                "**Jayverse devnet:** when you connect MetaMask, Verex asks it to add and switch to the devnet. To add it by hand, use network name `Jayverse Devnet`, RPC `https://devnet.jaylabs.xyz/rpc`, chain id `313370`, currency symbol `ETH` and explorer `https://explorer.devnet.jaylabs.xyz`.",
                "**Local Anvil** can't be added as its own network. MetaMask allows one network per chain id and refuses with \"This Chain ID is currently used by the Sepolia network\". Add the local node as a second RPC under Sepolia instead (steps below).",
              ],
            },
            {
              ol: [
                "Open Settings → Networks → **Sepolia** (or press *edit the original network* in the refusal).",
                "Open the **Default RPC URL** list and choose **Add RPC URL**.",
                "Enter `http://127.0.0.1:8545`, name it `Local Anvil`, and save.",
                "Pick **Local Anvil** in that list while you work locally, and switch back to the original RPC for real Sepolia.",
              ],
            },
            {
              note: "While Local Anvil is selected, \"Sepolia\" in MetaMask shows the fork's balances, not the testnet's. After Anvil restarts, MetaMask still remembers the old nonce and transactions fail; Settings → Advanced → **Clear activity tab data** fixes it.",
            },
          ],
        },
        {
          id: "live",
          heading: "Live status",
          blocks: [
            {
              p: "This page doesn't change by the minute. For each network's latest blocks, the devnet's health and faucet budget, and the whole Jayverse address book read live, see `https://www.jaylabs.xyz/chains`.",
            },
          ],
        },
      ],
    },
    ko: {
      title: "네트워크: 로컬, 데브넷, Sepolia",
      summary: "Jayverse가 쓰는 세 체인, Verex의 각 환경이 어느 체인을 쓰는지, 그리고 MetaMask에 추가하는 방법.",
      lead: "Verex는 블록체인과 AI 서비스로 이루어진 작은 생태계 Jayverse의 서비스 가운데 하나이고, Jayverse의 서비스들은 세 네트워크를 함께 씁니다. 세 네트워크는 서로 바꿔 쓸 수 없고, 저마다 맡은 일이 있습니다. 이 문서는 각 네트워크의 쓰임새, Verex의 각 환경이 어디를 바라보는지, 지갑에서 각 네트워크에 닿는 방법을 정리합니다.",
      sections: [
        {
          id: "three",
          heading: "세 네트워크, 세 가지 일",
          blocks: [
            {
              table: {
                head: ["네트워크", "체인 id", "맡은 일"],
                rows: [
                  [
                    "**로컬 Anvil**",
                    "`11155111`",
                    "개발자 컴퓨터 위의 개발 루프입니다. Sepolia를 포크하면서 체인 id를 일부러 Sepolia와 같게 두었기 때문에, MetaMask의 실제 delegation framework가 그대로 동작합니다. 초기화하고, 스냅숏을 찍고, 마음껏 망가뜨려도 됩니다. 블록은 트랜잭션이 들어올 때만 만들어집니다.",
                  ],
                  [
                    "**Jayverse 데브넷**",
                    "`313370`",
                    "클라우드 서비스들이 함께 바라보는 공유 상태입니다. 늘 켜져 있고, 약 12초마다 블록이 하나씩 생기며, Jayverse 주소록이 시드되어 있습니다. 로컬 체인처럼 Sepolia의 포크지만 체인 id는 따로 씁니다.",
                  ],
                  [
                    "**Sepolia**",
                    "`11155111`",
                    "실제 공개 테스트넷입니다. 가격 피드와 옵티미스틱 오라클은 여기서만 답하고, 두 포크에서는 포크한 시점에 멈춰 있습니다. Sepolia를 계속 쓰는 가장 큰 이유가 이것입니다.",
                  ],
                ],
              },
            },
            {
              note: "로컬 체인과 Sepolia는 체인 id `11155111`을 함께 씁니다. 로컬 포크에서 서명한 트랜잭션은 진짜 Sepolia에서도 유효하니, 로컬에서는 버려도 되는 키만 쓰고 Sepolia에 자산이 있는 키는 절대 쓰지 마세요.",
            },
          ],
        },
        {
          id: "endpoints",
          heading: "엔드포인트, 익스플로러, 포싯",
          blocks: [
            {
              table: {
                head: ["네트워크", "RPC", "익스플로러 · 포싯"],
                rows: [
                  [
                    "**로컬 Anvil**",
                    "`http://127.0.0.1:8545` (WebSocket도 같은 포트)",
                    "익스플로러 화면은 없고, Anvil이 Otterscan의 `ots_*` 메서드에 답합니다. 포싯 대신 Anvil이 준비해 둔 계정 열 개가 각각 10,000 ETH를 들고 시작합니다.",
                  ],
                  [
                    "**Jayverse 데브넷**",
                    "`https://devnet.jaylabs.xyz/rpc` · WebSocket `wss://devnet.jaylabs.xyz/ws`",
                    "Otterscan은 `https://explorer.devnet.jaylabs.xyz`, 포싯은 `https://devnet.jaylabs.xyz/faucet`이며 주소별·하루별 한도가 있습니다. 상태는 `https://devnet.jaylabs.xyz/status`에서 봅니다.",
                  ],
                  [
                    "**Sepolia**",
                    "공개 Sepolia RPC 아무거나",
                    "익스플로러는 Etherscan(`https://sepolia.etherscan.io`)입니다. 포싯은 공개 포싯(Google Cloud, Alchemy)을 쓰고, Jayverse가 따로 운영하지는 않습니다.",
                  ],
                ],
              },
            },
          ],
        },
        {
          id: "verex",
          heading: "Verex 환경별 네트워크",
          blocks: [
            {
              table: {
                head: ["환경", "네트워크", "컨트랙트"],
                rows: [
                  [
                    "**로컬** (개발자 컴퓨터)",
                    "로컬 Anvil",
                    "이 저장소의 스크립트가 배포하는 백본 전체이고, 모의 오라클도 들어 있습니다. 체인을 초기화하면 주소가 바뀌니 로컬 API의 `GET /config`에서 읽으세요.",
                  ],
                  [
                    "**프로덕션** (`verex.jaylabs.xyz`)",
                    "Jayverse 데브넷 (2026-09-15부터)",
                    "jUSD `0x55F1b740d15c097eD1FfD0520540131A5B7127e6`, ConditionalTokens `0x8676ea7FcCf586fBaB48B36e635264C473651B40`, CTFExchange `0xF9abc16a92BFfA62a83c697264Bb4C05167991b5`. 데브넷에는 UMA 어댑터가 없습니다.",
                  ],
                  [
                    "**스테이징**",
                    "Sepolia",
                    "UMA 어댑터와 모의 오라클까지 갖춘 자기만의 백본입니다. 주소는 '아키텍처: 웹, API, Sepolia' 문서에 있습니다.",
                  ],
                ],
              },
            },
            {
              note: "2026-12-02 기준으로 데브넷의 프로덕션 주소 세 곳에는 컨트랙트 코드가 없습니다. 배포한 뒤에 데브넷을 다시 포크했기 때문입니다. 그래서 백본을 데브넷에 다시 배포할 때까지 프로덕션의 온체인 정산은 멈춰 있습니다. 2026-09-15 전까지 프로덕션이 쓰던 Sepolia 백본은 아직 배포되어 있고, 오라클이 필요한 결과 확정 테스트에 계속 쓰입니다.",
            },
          ],
        },
        {
          id: "metamask",
          heading: "MetaMask에 추가하기",
          blocks: [
            {
              ul: [
                "**Sepolia**는 MetaMask에 기본으로 들어 있습니다. 네트워크 목록에서 *테스트 네트워크 보기*를 켜세요.",
                "**Jayverse 데브넷:** MetaMask를 연결하면 Verex가 데브넷을 추가하고 전환해 달라고 요청합니다. 손으로 추가하려면 네트워크 이름 `Jayverse Devnet`, RPC `https://devnet.jaylabs.xyz/rpc`, 체인 id `313370`, 통화 기호 `ETH`, 익스플로러 `https://explorer.devnet.jaylabs.xyz`를 넣으세요.",
                "**로컬 Anvil**은 따로 된 네트워크로 추가할 수 없습니다. MetaMask는 체인 id 하나에 네트워크를 하나만 허용해서 \"This Chain ID is currently used by the Sepolia network\"라며 거절합니다. 대신 로컬 노드를 Sepolia 아래 두 번째 RPC로 추가하세요(아래 순서).",
              ],
            },
            {
              ol: [
                "설정 → 네트워크 → **Sepolia**를 엽니다. 거절 화면의 *edit the original network*를 눌러도 됩니다.",
                "**Default RPC URL** 목록을 열고 **Add RPC URL**을 고릅니다.",
                "`http://127.0.0.1:8545`를 넣고 이름을 `Local Anvil`로 해서 저장합니다.",
                "로컬에서 작업할 때는 그 목록에서 **Local Anvil**을 고르고, 진짜 Sepolia를 쓸 때는 원래 RPC로 돌려 둡니다.",
              ],
            },
            {
              note: "Local Anvil을 골라 둔 동안 MetaMask의 \"Sepolia\"는 테스트넷이 아니라 포크의 잔액을 보여 줍니다. Anvil을 다시 켜면 MetaMask가 예전 nonce를 기억하고 있어서 트랜잭션이 실패하는데, 설정 → 고급 → **Clear activity tab data**로 해결됩니다.",
            },
          ],
        },
        {
          id: "live",
          heading: "실시간 상태",
          blocks: [
            {
              p: "이 문서는 분 단위로 바뀌지 않습니다. 각 네트워크의 최근 블록, 데브넷의 상태와 포싯 한도, Jayverse 주소록 전체를 실시간으로 보려면 `https://www.jaylabs.xyz/chains`를 여세요.",
            },
          ],
        },
      ],
    },
  },
};
