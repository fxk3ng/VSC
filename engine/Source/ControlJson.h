#pragma once

#include <juce_core/juce_core.h>
#include "AudioEngine.h"
#include "ProcessTapManager.h"
#include "Upmix.h"

// What the parts of the control server share: reading requests, answering them, and the
// settings as JSON, on the wire and in the files.

namespace httplib { struct Request; struct Response; }

struct BadRequest {};                                                       // thrown by parseBody, answered with 400
juce::var parseBody (const httplib::Request&);
void reply (httplib::Response&, const juce::var&);
void reply (httplib::Response&, juce::DynamicObject::Ptr);
void replyText (httplib::Response&, const juce::String& json);              // for what is asked for many times a second
void replyOk (httplib::Response&, bool ok = true);
void refuse (httplib::Response&, int status, const juce::String& why);      // {error: why}, shown to the user

ProcessTapManager::DuckSettings duckingFromVar (juce::DynamicObject&);
juce::var duckingToVar (const ProcessTapManager::DuckSettings&);

juce::var rackToVar (EqRack&, int numChannels);
void applyRack (EqRack&, const juce::var&);                                 // also as in old presets: {global, left, right}
void applySwitched (EqRack&, const juce::var&);                             // with its switch

juce::var routerToVar (Router&, int numIn, int numOut);
void applyRouter (Router&, const juce::var&);                               // only what is there

juce::String fullStateJson (AudioEngine&, bool includeAudio = true, const juce::var& room = {});
void applyFull (AudioEngine&, const juce::var&, bool withDevices = false);

juce::var outputsToVar (AudioEngine&);
juce::var inputsToVar (AudioEngine&);

inline constexpr const char* roleNames[] = { "L", "R", "C", "Sub", "Ls", "Rs", "Lb", "Rb", "Tl", "Tr" };
static_assert (std::size (roleNames) == Upmix::numRoles);
int roleFrom (const juce::var&);                                            // -1: none of them
