/**
 * The Commons › Work tab: the one Work board (Hiring · For hire), embedded under the Commons header.
 */
import React from 'react';
import CommonsWorkBoard from '../CommonsWorkBoard';

interface Props {
  navigation: {
    goBack: () => void;
    navigate: (screen: string, params?: Record<string, unknown>) => void;
  };
}

export default function CommonsWorkTab({ navigation }: Props) {
  return <CommonsWorkBoard navigation={navigation} embedded />;
}
