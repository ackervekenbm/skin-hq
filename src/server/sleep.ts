// Copyright © 2026 Bram Van Den Ackerveken (https://github.com/ackervekenbm)
// SPDX-License-Identifier: AGPL-3.0-or-later

export const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))
