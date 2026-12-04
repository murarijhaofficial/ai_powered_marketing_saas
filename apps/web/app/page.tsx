import { connection } from "next/server";

export default async function Home() {
  await connection();

  return (
    <div className="overview">
      <section className="intro" aria-labelledby="overview-title">
        <h1 id="overview-title">Marketing<br />workspace</h1>
        <p>Workspace setup is in progress.</p>
      </section>
      <section className="health" aria-labelledby="health-title">
        <h2 id="health-title">Web service</h2>
        <p>The health endpoint returns the web service’s liveness response.</p>
        <a href="/health/live">Open web health</a>
      </section>
    </div>
  );
}
