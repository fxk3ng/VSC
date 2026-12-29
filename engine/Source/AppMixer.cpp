#include "AppMixerCore.h"

bool AppMixer::Impl::begin (Entry& e, const Entries& prev)
{
    { std::lock_guard<std::mutex> lk (duckMtx);
      e.isTrigger.store (triggerBundles.count (e.bundleId) > 0);
      e.isExempt.store (exemptBundles.count (e.bundleId) > 0); }
    // Carry the fader across a process-set change — a new tab spawning a
    // helper must not silently reset that app to 0 dB.
    for (auto& p : prev)
        if (p->pid == e.pid)
        {
            e.gain.store (p->gain.load());
            e.duck.store (p->duck.load());
            e.heardAt.store (p->heardAt.load());
            e.controlled.store (p->controlled.load());
            return e.controlled.load();
        }
    // First sighting this session: restore what this app was left at.
    std::lock_guard<std::mutex> lk (savedMtx);
    const auto sg = savedGains.find (e.bundleId);
    if (sg == savedGains.end() || std::fabs (sg->second - 1.0f) <= 0.005f) return false;
    e.gain.store (sg->second);
    return true;
}

// Returns whether there is something to do: switched on, or on the way back to 0 dB.
bool AppMixer::Impl::duckTick()
{
    const double now = seconds();
    DuckConfig cfg;
    std::vector<std::string> byTab;
    {
        std::lock_guard<std::mutex> lk (duckMtx);
        cfg = duckCfg;
        for (auto& b : tabBrowsers) if (now < b.second.byTabUntil) byTab.push_back (b.first);
    }
    auto runsByTab = [&byTab] (const Entry& e)
    {
        return std::any_of (byTab.begin(), byTab.end(), [&e] (auto& p) { return e.bundleId.rfind (p, 0) == 0; });
    };

    std::vector<std::shared_ptr<Entry>> es;
    { std::lock_guard<std::mutex> lk (mtx); es = entries; }

    bool anyTrigger = false;
    for (auto& e : es)
        if (e->isTrigger.load() && e->level.load() > cfg.threshold && ! runsByTab (*e)) { anyTrigger = true; break; }
    if (anyTrigger) { std::lock_guard<std::mutex> lk (duckMtx); triggerActiveUntil = now + (double) cfg.holdMs / 1000.0; }
    const bool ducking = isDucking();

    constexpr float dt = 0.016f;   // ~60 Hz tick
    const float aCoef = 1.0f - std::exp (-dt / (std::max (1.0f, cfg.attackMs)  / 1000.0f));
    const float rCoef = 1.0f - std::exp (-dt / (std::max (1.0f, cfg.releaseMs) / 1000.0f));

    bool moving = false;
    for (auto& e : es)
    {
        // Only slaves are ducked, and nothing when the feature is off (target
        // 1.0 then ramps everything smoothly back to unity).
        const float targetDuck = ducking && ! e->isTrigger.load() && ! e->isExempt.load() && ! runsByTab (*e)
                                   ? cfg.duckLin : 1.0f;
        const float cur = e->duck.load();
        if (std::fabs (cur - targetDuck) > 0.0005f)
        {
            const float coef = targetDuck < cur ? aCoef : rCoef;   // down=attack, up=release
            float next = cur + (targetDuck - cur) * coef;
            if (std::fabs (next - targetDuck) < 0.001f) next = targetDuck;
            e->duck.store (next);
            applyControl (e);
            moving = true;
        }
    }
    return cfg.enabled || moving;
}

bool AppMixer::Impl::isDucking()
{
    const double now = seconds();
    std::lock_guard<std::mutex> lk (duckMtx);
    bool on = now < triggerActiveUntil;
    for (auto& b : tabBrowsers) on = on || now < b.second.masterUntil;
    return on && duckCfg.enabled;
}

void AppMixer::Impl::reportBrowser (const std::string& prefix, bool byTab, bool masterPlays)
{
    const double now = seconds();
    std::lock_guard<std::mutex> lk (duckMtx);
    auto& b = tabBrowsers[prefix];
    b.byTabUntil = byTab ? now + 4.0 : 0.0;              // as long as the UI shows its tabs
    if (masterPlays) b.masterUntil = now + (double) duckCfg.holdMs / 1000.0;
}

// ---- API ----------------------------------------------------------------
std::vector<AppMixer::App> AppMixer::Impl::getApps()
{
    const double now = meterClock();
    std::lock_guard<std::mutex> lk (mtx);
    std::vector<App> out;
    for (auto& e : entries)
    {
        const double heard = e->heardAt.load (std::memory_order_relaxed);
        const float gain = e->gain.load (std::memory_order_relaxed);
        out.push_back ({ (uint32_t) e->pid, e->pid, e->name, ! e->icon.empty(), e->bundleId, e->meter.read (now), gain,
                         e->energy.load (std::memory_order_relaxed), gain * e->duck.load (std::memory_order_relaxed),
                         heard > 0 && now - heard < App::keepSeconds });
    }
    return out;
}

std::string AppMixer::Impl::getIcon (uint32_t id)
{
    std::lock_guard<std::mutex> lk (mtx);
    for (auto& e : entries)
        if ((uint32_t) e->pid == id) return e->icon;
    return {};
}

std::vector<std::pair<std::string, float>> AppMixer::Impl::getGainsByBundle()
{
    std::lock_guard<std::mutex> lk (savedMtx);
    return { savedGains.begin(), savedGains.end() };       // running or not
}

void AppMixer::Impl::setDuckConfig (const DuckSettings& s)
{
    auto clamp = [] (float v, float lo, float hi, float dflt) { return std::isfinite (v) ? std::min (hi, std::max (lo, v)) : dflt; };
    const std::set<std::string> tb (s.triggers.begin(), s.triggers.end()), xb (s.exempt.begin(), s.exempt.end());
    {
        std::lock_guard<std::mutex> lk (duckMtx);
        duckCfg.enabled   = s.enabled;
        duckCfg.duckLin   = std::pow (10.0f, -clamp (s.db, 0.0f, 60.0f, 20.0f) / 20.0f);
        duckCfg.attackMs  = clamp (s.attackMs, 1.0f, 5000.0f, 80.0f);
        duckCfg.releaseMs = clamp (s.releaseMs, 1.0f, 10000.0f, 400.0f);
        if (s.threshold > 0.0f) duckCfg.threshold = s.threshold;
        triggerBundles = tb;
        exemptBundles = xb;
    }
    // Re-tag existing entries so a change takes effect without waiting for
    // the next enumeration pass.
    std::lock_guard<std::mutex> lk (mtx);
    for (auto& e : entries)
    {
        e->isTrigger.store (tb.count (e->bundleId) > 0);
        e->isExempt.store (xb.count (e->bundleId) > 0);
    }
}

AppMixer::DuckSettings AppMixer::Impl::getDuckConfig()
{
    std::lock_guard<std::mutex> lk (duckMtx);
    DuckSettings s;
    s.enabled   = duckCfg.enabled;
    s.db        = -20.0f * std::log10 (std::max (1e-4f, duckCfg.duckLin));
    s.attackMs  = duckCfg.attackMs;
    s.releaseMs = duckCfg.releaseMs;
    s.threshold = duckCfg.threshold;
    s.triggers.assign (triggerBundles.begin(), triggerBundles.end());
    s.exempt.assign (exemptBundles.begin(), exemptBundles.end());
    return s;
}

void AppMixer::Impl::applyGainsByBundle (const std::vector<std::pair<std::string, float>>& g)
{
    std::map<std::string, float> m;
    for (auto& kv : g) m[kv.first] = kv.second;
    { std::lock_guard<std::mutex> lk (savedMtx); savedGains = m; for (auto& kv : savedGains) kv.second = safeGain (kv.second); }   // future apps

    std::vector<std::pair<uint32_t, float>> apply;
    {
        std::lock_guard<std::mutex> lk (mtx);
        for (auto& e : entries)
            if (! e->bundleId.empty())
            {
                auto it = m.find (e->bundleId);
                apply.emplace_back ((uint32_t) e->pid, it != m.end() ? it->second : 1.0f);
            }
    }
    for (auto& kv : apply) setGain (kv.first, kv.second);
}

void AppMixer::Impl::setSavedGains (const std::vector<std::pair<std::string, float>>& g)
{
    {
        std::lock_guard<std::mutex> lk (savedMtx);
        savedGains.clear();
        for (auto& kv : g) savedGains[kv.first] = safeGain (kv.second);
    }

    // Apply to apps that are ALREADY here. Enumeration starts with the audio
    // engine, well before the control server has read the state file, so by
    // now most apps exist at unity and would never see a creation-time
    // restore. Apps that appear later are handled in rebuild().
    std::vector<std::pair<uint32_t, float>> apply;
    {
        std::lock_guard<std::mutex> lk (mtx);
        for (auto& e : entries)
        {
            if (e->bundleId.empty()) continue;
            if (std::fabs (e->gain.load() - 1.0f) > 0.005f) continue;   // user already set it
            for (auto& kv : g)
                if (kv.first == e->bundleId && std::fabs (kv.second - 1.0f) > 0.005f)
                    { apply.emplace_back ((uint32_t) e->pid, kv.second); break; }
        }
    }
    for (auto& kv : apply) setGain (kv.first, kv.second);
}

void AppMixer::Impl::setGain (uint32_t id, float gain)
{
    gain = safeGain (gain);
    std::shared_ptr<Entry> target;
    {
        std::lock_guard<std::mutex> lk (mtx);
        for (auto& e : entries) if ((uint32_t) e->pid == id) { target = e; break; }
    }
    if (! target) return;
    target->gain.store (gain, std::memory_order_relaxed);
    if (! target->bundleId.empty())
    {
        std::lock_guard<std::mutex> lk (savedMtx);
        savedGains[target->bundleId] = gain;
    }
    applyControl (target);
}

//==============================================================================
AppMixer::AppMixer() : impl (Impl::create()) {}
AppMixer::~AppMixer() = default;
bool AppMixer::isAvailable() const                     { return impl->available; }
std::vector<AppMixer::App> AppMixer::getApps()         { return impl->getApps(); }
std::string AppMixer::getIcon (uint32_t id)            { return impl->getIcon (id); }
void AppMixer::setGain (uint32_t id, float gain)       { impl->setGain (id, gain); }
void AppMixer::setWriterRunning (bool on)              { impl->setWriterRunning (on); }
void AppMixer::shutdown()                              { impl->shutdown(); }
std::vector<std::pair<std::string, float>> AppMixer::getGainsByBundle()                          { return impl->getGainsByBundle(); }
void AppMixer::setSavedGains (const std::vector<std::pair<std::string, float>>& g)               { impl->setSavedGains (g); }
void AppMixer::applyGainsByBundle (const std::vector<std::pair<std::string, float>>& g)          { impl->applyGainsByBundle (g); }
void AppMixer::setDucking (const DuckSettings& s)      { impl->setDuckConfig (s); }
AppMixer::DuckSettings AppMixer::getDucking()          { return impl->getDuckConfig(); }
void AppMixer::reportBrowser (const std::string& p, bool byTab, bool plays) { impl->reportBrowser (p, byTab, plays); }
bool AppMixer::isDucking()                             { return impl->isDucking(); }
void AppMixer::mixInto (float* l, float* r, int n) noexcept { impl->mixInto (l, r, n); }
