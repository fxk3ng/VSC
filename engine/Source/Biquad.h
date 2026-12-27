#pragma once

#include <cmath>

//==============================================================================
// Dependency-free biquad DSP: filter types + RBJ "Audio EQ Cookbook"
// coefficients + a stateful Transposed-Direct-Form-II sample processor. No JUCE
// or app dependencies so it can be reused verbatim in a standalone AU later, and
// no heap allocation so coefficient recompute is audio-thread safe. The SAME
// formulas are mirrored in the web UI (webui/src/dsp.ts) so the drawn curve
// matches what is heard.
//==============================================================================
namespace vsc
{
    enum class FilterType
    {
        Peaking = 0,
        LowShelf = 1,
        HighShelf = 2,
        LowPass = 3,
        HighPass = 4,
        Notch = 5,
    };

    // Normalised (a0 = 1). Double precision: with float, a 20 Hz band at 96/192 kHz
    // is off by up to several dB because its poles sit extremely close to z = 1.
    struct Coeffs { double b0 = 1, b1 = 0, b2 = 0, a1 = 0, a2 = 0; };

    // Low-frequency oscillator shapes for parameter modulation (e.g. filter
    // frequency sweeps). lfoSample() returns a bipolar value in [-1, 1] for a
    // phase in [0, 1). Mirrored in the web UI so labels/behaviour match.
    // Only continuous shapes — saw/square jump discontinuously, which sweeps the
    // filter abruptly and pumps low-frequency energy, so they are excluded.
    enum class LfoShape { Sine = 0, Triangle = 1 };

    inline float lfoSample (float phase, LfoShape shape) noexcept
    {
        phase -= std::floor (phase);                       // wrap to [0, 1)
        switch (shape)
        {
            case LfoShape::Sine:     return std::sin (6.28318530717958648f * phase);
            case LfoShape::Triangle: return 1.0f - 4.0f * std::fabs (phase - 0.5f);
        }
        return 0.0f;
    }

    inline Coeffs computeCoeffs (FilterType type, double freqHz, double gainDb, double q, double fs) noexcept
    {
        constexpr double pi = 3.14159265358979323846;
        const double f  = (freqHz < 1.0) ? 1.0 : (freqHz > fs * 0.49 ? fs * 0.49 : freqHz);
        const double qq = (q < 0.0001) ? 0.0001 : q;
        const double A  = std::pow (10.0, gainDb / 40.0);
        const double w0 = 2.0 * pi * f / fs;
        const double cw = std::cos (w0);
        const double sw = std::sin (w0);
        const double alpha = sw / (2.0 * qq);
        const double sqA = std::sqrt (A);

        double b0 = 1, b1 = 0, b2 = 0, a0 = 1, a1 = 0, a2 = 0;

        switch (type)
        {
            case FilterType::Peaking:
                b0 = 1 + alpha * A;  b1 = -2 * cw;      b2 = 1 - alpha * A;
                a0 = 1 + alpha / A;  a1 = -2 * cw;      a2 = 1 - alpha / A;  break;

            case FilterType::LowShelf:
                b0 =      A * ((A + 1) - (A - 1) * cw + 2 * sqA * alpha);
                b1 =  2 * A * ((A - 1) - (A + 1) * cw);
                b2 =      A * ((A + 1) - (A - 1) * cw - 2 * sqA * alpha);
                a0 =          (A + 1) + (A - 1) * cw + 2 * sqA * alpha;
                a1 =     -2 * ((A - 1) + (A + 1) * cw);
                a2 =          (A + 1) + (A - 1) * cw - 2 * sqA * alpha;  break;

            case FilterType::HighShelf:
                b0 =      A * ((A + 1) + (A - 1) * cw + 2 * sqA * alpha);
                b1 = -2 * A * ((A - 1) + (A + 1) * cw);
                b2 =      A * ((A + 1) + (A - 1) * cw - 2 * sqA * alpha);
                a0 =          (A + 1) - (A - 1) * cw + 2 * sqA * alpha;
                a1 =      2 * ((A - 1) - (A + 1) * cw);
                a2 =          (A + 1) - (A - 1) * cw - 2 * sqA * alpha;  break;

            case FilterType::LowPass:
                b0 = (1 - cw) / 2;  b1 = 1 - cw;   b2 = (1 - cw) / 2;
                a0 = 1 + alpha;     a1 = -2 * cw;  a2 = 1 - alpha;  break;

            case FilterType::HighPass:
                b0 = (1 + cw) / 2;  b1 = -(1 + cw); b2 = (1 + cw) / 2;
                a0 = 1 + alpha;     a1 = -2 * cw;   a2 = 1 - alpha;  break;

            case FilterType::Notch:
                b0 = 1;          b1 = -2 * cw;  b2 = 1;
                a0 = 1 + alpha;  a1 = -2 * cw;  a2 = 1 - alpha;  break;
        }

        Coeffs c;
        c.b0 = b0 / a0; c.b1 = b1 / a0; c.b2 = b2 / a0;
        c.a1 = a1 / a0; c.a2 = a2 / a0;
        return c;
    }

    // One biquad's state for one channel. Transposed Direct Form II.
    struct BiquadState
    {
        double z1 = 0.0, z2 = 0.0;
        void reset() noexcept { z1 = z2 = 0.0; }

        inline float process (float in, const Coeffs& c) noexcept
        {
            const double x = in;
            const double y = c.b0 * x + z1;
            z1 = c.b1 * x - c.a1 * y + z2;
            z2 = c.b2 * x - c.a2 * y;
            if (! std::isfinite (z1) || ! std::isfinite (z2)) { z1 = z2 = 0.0; return std::isfinite (y) ? (float) y : 0.0f; }
            return (float) y;
        }
    };
}
