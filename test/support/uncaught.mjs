/** Runs `run` and returns the messages of the errors that nothing caught meanwhile, which would end the test run. */
export async function uncaughtIn(run) {
  const messages = [];
  const caught = (error) => messages.push(error.message);
  const before = process.listeners("uncaughtException");
  process.removeAllListeners("uncaughtException");
  process.on("uncaughtException", caught);
  try {
    await run();
  } finally {
    process.off("uncaughtException", caught);
    for (const listener of before) process.on("uncaughtException", listener);
  }
  return messages;
}
