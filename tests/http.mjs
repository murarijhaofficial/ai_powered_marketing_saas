import { once } from "node:events";

export async function listen(t, server) {
  const ready = once(server, "listening");
  server.listen(0, "127.0.0.1");
  await ready;
  t.after(() => new Promise((resolve, reject) => {
    server.close((error) => error ? reject(error) : resolve());
  }));
  return `http://127.0.0.1:${server.address().port}`;
}
