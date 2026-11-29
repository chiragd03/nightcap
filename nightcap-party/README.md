# nightcap-party

The watch party relay. It passes small timing messages between the screens in a party (play, pause,
where everyone is), never video, file names or links. Each owner runs their own; there's no central
service and no party account.

The easy way is the setup tool: run `nightcap`, then add a relay from its Manage screen. It runs it on
this computer, on Kubernetes, or writes the files for another machine.

## By hand

At home, with Docker (the steps are at the top of [`compose.yaml`](compose.yaml)):

```sh
PARTY_RELAY_ID=<the relay id> PARTY_NAME="Home relay" docker compose up -d
docker compose logs tunnel      # its public https address, for friends outside the home
```

The servers' keys go in the file `./party-host-keys`, never in the environment.

## Develop and test

Needs Node 22.6 or newer.

```sh
npm ci
npm test            # the relay's tests
npm run relay       # runs the relay on this computer
```

Whoever runs a relay can see names, network addresses and what's playing. Add only relays you trust.
