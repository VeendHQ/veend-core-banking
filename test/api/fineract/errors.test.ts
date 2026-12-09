/**
 * Fineract error bodies, pinned field by field against Apache Fineract's ApiGlobalErrorResponse and
 * ApiParameterError (develop, read 2026-12-09). A change here is a change to the API contract.
 */

import { expect } from 'chai';
import {
  badClientRequest,
  conflict,
  dataIntegrityError,
  domainRuleViolation,
  FineractApiError,
  generalError,
  invalidTenantIdentifier,
  loanIsLocked,
  notFound,
  parameterError,
  parameterErrorWithValue,
  serverSideError,
  serviceUnavailable,
  unAuthenticated,
  unAuthorized,
  validationErrors
} from '../../../src/api/fineract/errors.js';

describe('api/fineract: error bodies (ApiGlobalErrorResponse)', function () {
  it('400 validation: Fineract code and message, one entry per problem', function () {
    const err = validationErrors([parameterError('validation.msg.client.firstname.cannot.be.blank', 'The parameter `firstname` is mandatory.', 'firstname', null)]);
    expect(err).to.be.instanceOf(FineractApiError);
    expect(err.status).to.equal(400);
    expect(err.body).to.deep.equal({
      developerMessage: 'The request was invalid. This typically will happen due to validation errors which are provided.',
      httpStatusCode: '400',
      defaultUserMessage: 'Validation errors exist.',
      userMessageGlobalisationCode: 'validation.msg.validation.errors.exist',
      errors: [
        {
          developerMessage: 'The parameter `firstname` is mandatory.',
          defaultUserMessage: 'The parameter `firstname` is mandatory.',
          userMessageGlobalisationCode: 'validation.msg.client.firstname.cannot.be.blank',
          parameterName: 'firstname',
          value: null,
          args: [{ value: null }]
        }
      ]
    });
  });

  it('httpStatusCode is a string, as in Fineract', function () {
    for (const err of [validationErrors([]), unAuthenticated(), notFound('c', 'm'), conflict(), serverSideError()]) {
      expect(err.body.httpStatusCode).to.be.a('string').and.equal(String(err.status));
    }
  });

  it('400 with a caller code keeps an empty errors list', function () {
    expect(badClientRequest('error.msg.x', 'X').body.errors).to.deep.equal([]);
  });

  it('401 unauthenticated and invalid tenant carry no errors list', function () {
    expect(unAuthenticated().body).to.deep.equal({
      developerMessage: 'Invalid authentication details were passed in api request.',
      httpStatusCode: '401',
      defaultUserMessage: 'Unauthenticated. Please login.',
      userMessageGlobalisationCode: 'error.msg.not.authenticated'
    });
    expect(invalidTenantIdentifier().body).to.deep.equal({
      developerMessage: 'Invalid tenant details were passed in api request.',
      httpStatusCode: '401',
      defaultUserMessage: 'Invalid tenant identifier provided with request.',
      userMessageGlobalisationCode: 'error.msg.invalid.tenant.identifier'
    });
  });

  it('403 no permission puts the reason in the entry', function () {
    const err = unAuthorized('User has no authority to: CREATE_CLIENT');
    expect(err.status).to.equal(403);
    expect(err.body).to.deep.include({
      developerMessage:
        'The user associated with credentials passed on this request does not have sufficient privileges to perform this action.',
      httpStatusCode: '403',
      defaultUserMessage: 'Insufficient privileges to perform this action.',
      userMessageGlobalisationCode: 'error.msg.not.authorized'
    });
    expect(err.body.errors).to.deep.equal([generalError('error.msg.not.authorized', 'User has no authority to: CREATE_CLIENT')]);
  });

  it('403 domain rule violation names the rule in the entry, with parameterName "id"', function () {
    const err = domainRuleViolation('error.msg.loan.transaction.date.cannot.be.in.closed.period', 'Transaction date is in a closed period.', '2026-10-28');
    expect(err.status).to.equal(403);
    expect(err.body).to.deep.equal({
      developerMessage: 'Request was understood but caused a domain rule violation.',
      httpStatusCode: '403',
      defaultUserMessage: 'Errors contain reason for domain rule violation.',
      userMessageGlobalisationCode: 'validation.msg.domain.rule.violation',
      errors: [
        {
          developerMessage: 'Transaction date is in a closed period.',
          defaultUserMessage: 'Transaction date is in a closed period.',
          userMessageGlobalisationCode: 'error.msg.loan.transaction.date.cannot.be.in.closed.period',
          parameterName: 'id',
          value: null,
          args: [{ value: '2026-10-28' }]
        }
      ]
    });
  });

  it('403 data integrity uses the caller code at the top level', function () {
    const err = dataIntegrityError('error.msg.client.duplicate.externalId', 'Client with externalId X already exists', 'externalId', 'X');
    expect(err.status).to.equal(403);
    expect(err.body.userMessageGlobalisationCode).to.equal('error.msg.client.duplicate.externalId');
    expect(err.body.developerMessage).to.equal('The request caused a data integrity issue to be fired by the database.');
    expect(err.body.defaultUserMessage).to.equal('Client with externalId X already exists');
    expect(err.body.errors?.[0]).to.deep.include({ parameterName: 'externalId', developerMessage: err.body.developerMessage });
  });

  it('404 not found', function () {
    const err = notFound('error.msg.client.id.invalid', 'Client with identifier 7 does not exist', 7);
    expect(err.status).to.equal(404);
    expect(err.body).to.deep.equal({
      developerMessage: 'The requested resource is not available.',
      httpStatusCode: '404',
      defaultUserMessage: 'The requested resource is not available.',
      userMessageGlobalisationCode: 'error.msg.resource.not.found',
      errors: [generalError('error.msg.client.id.invalid', 'Client with identifier 7 does not exist', 7)]
    });
  });

  it('409 concurrent modification and COB lock', function () {
    expect(conflict('query', 'unknown').body).to.deep.equal({
      developerMessage: 'The server is currently unable to handle the request due to concurrent modification on query [unknown], please try again',
      httpStatusCode: '409',
      defaultUserMessage: 'The server is currently unable to handle the request due to concurrent modification on query [unknown], please try again',
      userMessageGlobalisationCode: 'error.msg.platform.service.query.conflict'
    });
    expect(conflict().body.userMessageGlobalisationCode).to.equal('error.msg.platform.service.unknown.conflict');
    expect(loanIsLocked(48211).body).to.deep.equal({
      developerMessage: 'Loan is locked by the COB job. Loan ID: 48211',
      httpStatusCode: '409',
      defaultUserMessage: 'Loan is locked by the COB job. Loan ID: 48211',
      userMessageGlobalisationCode: 'error.msg.loan.locked'
    });
  });

  it('503 and 500 hide detail behind Fineract messages', function () {
    const unavailable = serviceUnavailable('error.msg.x', 'Detail');
    expect(unavailable.status).to.equal(503);
    expect(unavailable.body.userMessageGlobalisationCode).to.equal('error.msg.platform.service.unavailable');
    expect(unavailable.body.defaultUserMessage).to.equal('The server is currently unable to handle the request , please try after some time.');
    const internal = serverSideError();
    expect(internal.status).to.equal(500);
    expect(internal.body.userMessageGlobalisationCode).to.equal('error.msg.platform.server.side.error');
    expect(internal.body.developerMessage).to.equal('An unexpected error occurred on the platform server.');
  });

  it('parameter errors: developerMessage mirrors the user message; value only when asked', function () {
    expect(parameterError('c', 'm', 'p', 1, 'x')).to.deep.equal({
      developerMessage: 'm',
      defaultUserMessage: 'm',
      userMessageGlobalisationCode: 'c',
      parameterName: 'p',
      value: null,
      args: [{ value: 1 }, { value: 'x' }]
    });
    expect(parameterErrorWithValue('c', 'm', 'p', 'sent').value).to.equal('sent');
    expect(generalError('c', 'm').parameterName).to.equal('id');
  });
});
