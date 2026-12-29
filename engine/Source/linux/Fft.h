#pragma once

#include <cmath>
#include <complex>
#include <cstddef>
#include <utility>
#include <vector>

//==============================================================================
// Fft: for a power of two, with the interface of juce::dsp::FFT.
//
// On a Mac JUCE uses the one of Apple. With what it has for Linux the upmix took twice as long
// on x86-64: 12 % of a core instead of 6 % at 48 kHz, 58 % instead of 28 % at 192 kHz.
// Stockham's algorithm with steps of four: in order by itself, and with the real and the
// imaginary parts apart, which the compiler can turn into vectors.
//==============================================================================
class Fft
{
public:
    explicit Fft (int order) : size ((size_t) 1 << order), scale (1.0f / (float) size)
    {
        for (auto* v : { &cosines, &sines, &re[0], &re[1], &im[0], &im[1] }) v->resize (size);
        for (size_t i = 0; i < size; ++i)
        {
            const double a = -2.0 * 3.14159265358979323846 * (double) i / (double) size;
            cosines[i] = (float) std::cos (a);
            sines[i] = (float) std::sin (a);
        }
    }

    // One at a time: the buffers are in here. `in` and `out` may be the same.
    void perform (const std::complex<float>* in, std::complex<float>* out, bool inverse) noexcept
    {
        // Backwards is forwards with the two parts swapped, before and after.
        const float* const f = reinterpret_cast<const float*> (in);
        float* const t = reinterpret_cast<float*> (out);
        const size_t first = inverse ? 1 : 0, second = 1 - first;
        for (size_t i = 0; i < size; ++i) { re[0][i] = f[2 * i + first]; im[0][i] = f[2 * i + second]; }

        int now = 0;
        size_t n = size, stride = 1;
        for (; n >= 4; n /= 4, stride *= 4, now = 1 - now)
            stepOfFour (re[now].data(), im[now].data(), re[1 - now].data(), im[1 - now].data(), n / 4, stride);
        if (n == 2) { stepOfTwo (re[now].data(), im[now].data(), re[1 - now].data(), im[1 - now].data(), stride); now = 1 - now; }

        const float g = inverse ? scale : 1.0f;
        const float* const r = re[now].data();
        const float* const i2 = im[now].data();
        for (size_t i = 0; i < size; ++i) { t[2 * i + first] = g * r[i]; t[2 * i + second] = g * i2[i]; }
    }

private:
    void stepOfFour (const float* __restrict xr, const float* __restrict xi, float* __restrict yr, float* __restrict yi, size_t m, size_t s) const noexcept
    {
        for (size_t p = 0; p < m; ++p)
        {
            const float c1 = cosines[p * s], s1 = sines[p * s], c2 = cosines[2 * p * s], s2 = sines[2 * p * s], c3 = cosines[3 * p * s], s3 = sines[3 * p * s];
            const float* const ar = xr + s * p; const float* const br = ar + s * m; const float* const cr = br + s * m; const float* const dr = cr + s * m;
            const float* const ai = xi + s * p; const float* const bi = ai + s * m; const float* const ci = bi + s * m; const float* const di = ci + s * m;
            float* const y0r = yr + 4 * s * p; float* const y1r = y0r + s; float* const y2r = y1r + s; float* const y3r = y2r + s;
            float* const y0i = yi + 4 * s * p; float* const y1i = y0i + s; float* const y2i = y1i + s; float* const y3i = y2i + s;
           #pragma GCC ivdep
            for (size_t q = 0; q < s; ++q)
            {
                const float sumR = ar[q] + cr[q], sumI = ai[q] + ci[q], difR = ar[q] - cr[q], difI = ai[q] - ci[q];
                const float sum2R = br[q] + dr[q], sum2I = bi[q] + di[q], dif2R = br[q] - dr[q], dif2I = bi[q] - di[q];
                const float u1r = difR + dif2I, u1i = difI - dif2R, u2r = sumR - sum2R, u2i = sumI - sum2I, u3r = difR - dif2I, u3i = difI + dif2R;
                y0r[q] = sumR + sum2R;            y0i[q] = sumI + sum2I;
                y1r[q] = u1r * c1 - u1i * s1;     y1i[q] = u1r * s1 + u1i * c1;
                y2r[q] = u2r * c2 - u2i * s2;     y2i[q] = u2r * s2 + u2i * c2;
                y3r[q] = u3r * c3 - u3i * s3;     y3i[q] = u3r * s3 + u3i * c3;
            }
        }
    }

    static void stepOfTwo (const float* __restrict xr, const float* __restrict xi, float* __restrict yr, float* __restrict yi, size_t s) noexcept
    {
        for (size_t q = 0; q < s; ++q)
        {
            yr[q] = xr[q] + xr[q + s]; yi[q] = xi[q] + xi[q + s];
            yr[q + s] = xr[q] - xr[q + s]; yi[q + s] = xi[q] - xi[q + s];
        }
    }

    size_t size;
    float scale;
    std::vector<float> cosines, sines, re[2], im[2];
};
