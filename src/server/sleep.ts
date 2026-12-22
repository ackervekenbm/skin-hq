// Copyright © 2026 Bram Van Den Ackerveken (https://github.com/ackervekenbm)
// All rights reserved.

export const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))
