import { api } from "../api";
import { go } from "../App";
import { Address, Badge, Button, Empty, ago, money, useLoad } from "../ui";

export function Projects() {
  const { data, error } = useLoad(() => api.projects());
  if (error) return <div className="notice tone-bad">{error}</div>;
  if (!data) return <div className="loading" aria-busy="true" />;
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
            <a key={p.id} className="project-card" href={`#/projects/${p.id}`}>
              <div className="row between">
                <div>
                  <p className="strong">{p.name}</p>
                  <p className="muted small">{p.domain}</p>
                </div>
                <Badge state={p.paused ? "paused" : "live"} />
              </div>
              <div className="kv">
                <span className="label">Received, 30 days</span>
                <span className="num strong">{money(p.payments30d ?? 0)}</span>
              </div>
              <div className="kv">
                <span className="label">Settles</span>
                <span>
                  {p.settlement.symbol} on {p.settlement.chainName}
                </span>
              </div>
              <div className="kv">
                <span className="label">To</span>
                {p.freshAddresses ? <span>a fresh address per payment</span> : <Address value={p.settlement.address} short />}
              </div>
              <div className="kv">
                <span className="label">Last checkout</span>
                <span className="muted">{ago(p.lastPaymentAt)}</span>
              </div>
            </a>
          ))}
        </div>
      )}
    </div>
  );
}
