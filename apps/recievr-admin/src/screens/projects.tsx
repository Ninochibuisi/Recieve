import { api } from "../api";
import { go } from "../App";
import { finish } from "../../../../brand/pass";
import { Art, Loading, Address, Badge, Button, Empty, ago, money, useLoad } from "../ui";

export function Projects() {
  const { data, error } = useLoad(() => api.projects());
  if (error) return <div className="notice tone-bad">{error}</div>;
  if (!data) return <Loading />;
  return (
    <div className="page">
      <header className="page-head">
        <div>
          <h1 className="h1">Projects</h1>
          <p className="muted">Each site or app that takes payments has its own keys and settlement wallet.</p>
        </div>
        <Button kind="black" onClick={() => go("/new")}>
          Add project
        </Button>
      </header>
      {data.length === 0 ? (
        <section className="panel">
          <Empty title="No projects yet.">Add one for each site that should take payments.</Empty>
        </section>
      ) : (
        <div className="cards">
          {data.map((p) => (
            <a key={p.id} className="project-card slip" href={`#/projects/${p.id}`}>
              <div className={`${finish(p.id).className} project-top`} data-thing={p.id}>
                <Art id={p.id} />
                <div className="row between">
                  <div>
                    <p className="project-name">{p.name}</p>
                    <p className="pass-2 small">{p.domain}</p>
                  </div>
                  <span className="pass-2 small">{p.paused ? "Paused" : "Live"}</span>
                </div>
                <p>
                  <span className="project-sum num">{money(p.payments30d ?? 0)}</span> <span className="pass-2 small">in 30 days</span>
                </p>
              </div>
              <div className="project-facts">
                <div className="kv">
                  <span className="label">
                    {p.settlement.symbol} on {p.settlement.chainName}
                  </span>
                  {p.freshAddresses ? <span>New address each time</span> : <Address value={p.settlement.address} short />}
                </div>
                <div className="kv">
                  <span className="label">Last checkout</span>
                  <span>{ago(p.lastPaymentAt)}</span>
                </div>
              </div>
            </a>
          ))}
        </div>
      )}
    </div>
  );
}
