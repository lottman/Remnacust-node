import type { Request, RequestHandler } from 'express';

import { json } from 'body-parser';
import passport from 'passport';

import { UnauthorizedException } from '@nestjs/common';

export function createManagementIngress() {
    const privateRequests = new WeakSet<Request>();
    const parseJson = json({ limit: '1000mb' });

    const parseManagementBody: RequestHandler = (req, res, next) => {
        if (
            privateRequests.delete(req) ||
            (req.headers['content-length'] === undefined &&
                req.headers['transfer-encoding'] === undefined)
        ) {
            next();
            return;
        }

        passport.authenticate(
            'registeredUserJWT',
            { session: false },
            (error: unknown, user: unknown, info: unknown) => {
                if (error || !user || info instanceof Error) {
                    res.setHeader('Connection', 'close');
                    next(new UnauthorizedException('Unauthorized'));
                    return;
                }

                parseJson(req, res, next);
            },
        )(req, res, next);
    };

    const forwardInternal = (forward: RequestHandler): RequestHandler => {
        return (req, res, next) => {
            privateRequests.add(req);
            forward(req, res, next);
        };
    };

    return { parseManagementBody, forwardInternal };
}
