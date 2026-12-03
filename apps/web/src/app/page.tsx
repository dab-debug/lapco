export default function Home() {
  return (
    <main className="shell">
      <header><div><p className="eyebrow">BUSINESS MANAGEMENT V3</p><h1>Business overview</h1></div><span className="status">Offline-ready foundation</span></header>
      <section className="notice"><strong>V3 foundation created</strong><p>The shared business engine and sync contracts are being built before the full screens. Your existing V2 records will be imported through a validated migration, not overwritten.</p></section>
      <section className="grid">
        {["Sales & invoices", "Inventory", "Deliveries", "Credit & payments", "Reports", "Team & permissions"].map((item) => <article key={item}><span className="dot" /><h2>{item}</h2><p>Module planned for the next implementation milestone.</p></article>)}
      </section>
    </main>
  );
}
