#include "Permissions.h"
#import <AVFoundation/AVFoundation.h>

namespace permissions
{
    State microphone()
    {
        switch ([AVCaptureDevice authorizationStatusForMediaType:AVMediaTypeAudio])
        {
            case AVAuthorizationStatusAuthorized:    return State::granted;
            case AVAuthorizationStatusNotDetermined: return State::undecided;
            case AVAuthorizationStatusDenied:
            case AVAuthorizationStatusRestricted:    break;
        }
        return State::denied;
    }

    void requestMicrophone (std::function<void()> answered)
    {
        [AVCaptureDevice requestAccessForMediaType:AVMediaTypeAudio
                                 completionHandler:^(BOOL) { dispatch_async (dispatch_get_main_queue(), ^{ answered(); }); }];
    }
}
