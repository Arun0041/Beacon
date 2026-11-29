# Mesh simulation experiment summary

Generated from 54 deterministic runs (seeds 1–3, 10-minute simulated drill each).

> **Scope notice:** these are _simulator_ results — a discrete-event model that reuses Beacon's
> production mesh policy (peer caps, gateway election, priority queues, TTL/dedup) but models
> links statistically. They are not WebRTC measurements and not physical-device measurements.
> Battery figures are relative model estimates, explicitly not physical readings.

## Full mesh vs adaptive partial mesh (plain scenario)

| Devices | Mode     | SOS delivery | SOS latency avg | P95     | Convergence | Coverage | Connections avg | Overhead/event | Battery used avg | Battery worst | Duplicates |
| ------- | -------- | ------------ | --------------- | ------- | ----------- | -------- | --------------- | -------------- | ---------------- | ------------- | ---------- |
| 10      | adaptive | 100%         | 620 ms          | 1052 ms | 121 ms      | 99%      | 27              | 23920 B        | 1.52%            | 2.18%         | 2624       |
| 10      | full     | 100%         | 621 ms          | 1048 ms | 73 ms       | 100%     | 45              | 39582 B        | 2.473%           | 3.063%        | 4679       |
| 25      | adaptive | 92%          | 627 ms          | 1061 ms | 249 ms      | 96%      | 64              | 51090 B        | 1.313%           | 2.077%        | 5581       |
| 25      | full     | 100%         | 578 ms          | 952 ms  | 79 ms       | 100%     | 300             | 247294 B       | 6.14%            | 7.443%        | 31383      |
| 50      | adaptive | 96%          | 707 ms          | 1146 ms | 340 ms      | 96%      | 132             | 102414 B       | 1.327%           | 2.013%        | 11219      |
| 50      | full     | 100%         | 631 ms          | 973 ms  | 86 ms       | 100%     | 1225            | 987206 B       | 12.373%          | 15.337%       | 128212     |
| 100     | adaptive | 92%          | 738 ms          | 1207 ms | 390 ms      | 93%      | 278             | 202090 B       | 1.317%           | 2.003%        | 22139      |
| 100     | full     | 100%         | 493 ms          | 892 ms  | 93 ms       | 100%     | 4950            | 3943500 B      | 24.783%          | 30.6%         | 517755     |
| 250     | adaptive | 100%         | 719 ms          | 1234 ms | 435 ms      | 95%      | 751             | 533343 B       | 1.39%            | 2.05%         | 58881      |
| 250     | full     | 100%         | 594 ms          | 948 ms  | 94 ms       | 100%     | 31125           | 24624147 B     | 61.977%          | 76.69%        | 3255424    |
| 500     | adaptive | 100%         | 823 ms          | 1190 ms | 464 ms      | 91%      | 1542            | 976763 B       | 1.27%            | 1.927%        | 106417     |
| 500     | full     | 100%         | 698 ms          | 1024 ms | 94 ms       | 100%     | 124750          | 98452994 B     | 123.543%         | 154.093%      | 13045960   |

## Failure scenarios (100 devices)

| Scenario  | Mode     | SOS delivery | Gateway failover | Partition recovery | Reconnections | Duplicates dropped |
| --------- | -------- | ------------ | ---------------- | ------------------ | ------------- | ------------------ |
| churn     | adaptive | 96%          | —                | —                  | 18            | 21569              |
| churn     | full     | 83%          | —                | —                  | 0             | 394268             |
| failover  | adaptive | 92%          | 16047 ms         | —                  | 0             | 22360              |
| failover  | full     | 100%         | 15382 ms         | —                  | 0             | 517693             |
| partition | adaptive | 79%          | —                | 416 ms             | 0             | 17237              |
| partition | full     | 75%          | —                | 88 ms              | 0             | 237694             |
