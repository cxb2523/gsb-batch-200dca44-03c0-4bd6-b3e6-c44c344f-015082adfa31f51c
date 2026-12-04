import streamlit as st

from core import ai, auth, db, insights, state
from core.theme import page_header, insight_card

page_header("AI Business Insights", "Executive-ready analysis generated from your data.", "✨")
if not state.require_data():
    st.stop()

df, mapping = state.active_df(), state.mapping()
name = state.active_name()
data_version = state.active_version()

c1, c2, c3 = st.columns([1, 1, 2])
if c1.button("🚀 Generate insights", type="primary", use_container_width=True):
    with st.spinner("Analysing your data…"):
        text, engine = insights.generate_report(df, mapping)
    state.store_insight(name, df, mapping, text, engine)
    db.log(auth.current_user(), "ai_insights", f"{name} [{data_version}] via {engine}")

if c2.button("🔄 Clear", use_container_width=True):
    state.clear_insight(name)
    st.rerun()

with c3:
    if ai.available():
        st.success("Gemini connected — insights are model-generated.", icon="🟢")
    else:
        st.info("Running the built-in offline analyst. Add a Gemini API key in Settings "
                "for narrative AI commentary.", icon="⚪")

st.write("")
for title, body, kind in insights.quick_cards(df, mapping):
    insight_card(title, body, kind)

# Version-aware lookup: a version mismatch is a miss, never stale text.
cached = state.get_insight(name, mapping)
if cached:
    st.divider()
    st.caption(f"Engine: {cached['engine']} · Data version: `{cached['version']}`")
    st.markdown(cached["text"])
    st.download_button("⬇ Download as Markdown", cached["text"],
                       f"insights_{name}.md", "text/markdown")
    if st.button("📄 Send to Report Generator"):
        # The text carries the exact dataset version it was generated from.
        st.session_state["_report_insights"] = state.make_report_handoff(cached)
        st.switch_page("views/reports.py")
else:
    if state.is_insight_stale(name):
        st.warning("The data changed since the last insight was generated, so the "
                   "cached text is no longer valid. Click **Generate insights** to "
                   "rebuild it for the current data.", icon="⚠️")
    st.info("Click **Generate insights** for a full report: executive summary, trends, "
            "best and worst products, opportunities, risks, customer insights and "
            "prioritised recommendations.")

with st.expander("What the AI sees (data brief)"):
    st.json(insights.build_brief(df, mapping), expanded=False)
